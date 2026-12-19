import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ACCOUNT_RETRY_AFTER_MIN_MS,
  MAX_REGISTERED_ACCOUNTS_PER_PROVIDER,
  MAX_TOTAL_REGISTERED_ACCOUNTS,
  STANDBY_ACCOUNT_STAGGER_MS,
  STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS,
  aggregateMultiHostQuotas,
  assertZeroSecretRegisteredAccountView,
  containsRawEmail,
  evaluateQuotaAlerts,
  groupHostQuotasForStatusBar,
  isPrimaryQuotaBar,
  isSecretLikeAccountString,
  partitionQuotaAccounts,
  sanitizeRegisteredAccountLabel,
  sanitizeRegisteredAccountView,
  shouldSkipStandbyQuotaProbe,
  type AgentQuotaBar,
  type HostSubscriptionAccount,
  type RegisteredAccountView,
} from "../src/index.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BASE_NOW_MS = Date.UTC(2026, 11, 19, 10, 0, 0);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Track 7 Protocol: Primary Quota Focus (Google/Antigravity Gemini vs Secondary Claude/GPT)", () => {
  const agyBars: AgentQuotaBar[] = [
    {
      provider: "google",
      source: "agy",
      originProvider: "antigravity",
      focusTier: "primary",
      account: "al***@example.com",
      label: "5h · Gemini",
      usedPct: 5,
      windowMinutes: 300,
      resetAt: BASE_NOW_MS + 4 * HOUR_MS,
    },
    {
      provider: "google",
      source: "agy",
      originProvider: "antigravity",
      focusTier: "primary",
      account: "al***@example.com",
      label: "7d · Gemini",
      usedPct: 10,
      windowMinutes: 10_080,
      resetAt: BASE_NOW_MS + 6 * DAY_MS,
    },
    {
      provider: "claude",
      source: "agy",
      originProvider: "antigravity",
      focusTier: "secondary",
      account: "al***@example.com",
      label: "7d · Claude/GPT",
      usedPct: 100, // Exhausted secondary bucket!
      windowMinutes: 10_080,
      resetAt: BASE_NOW_MS + 2 * DAY_MS,
    },
    {
      provider: "claude",
      source: "claude",
      focusTier: "primary",
      account: "na***@example.com",
      label: "5h窗口",
      usedPct: 25,
      windowMinutes: 300,
      resetAt: BASE_NOW_MS + 3 * HOUR_MS,
    },
  ];

  test("default aggregation & alerts keep Antigravity focused strictly on Gemini primary bars without Claude/GPT pollution", () => {
    assert.equal(isPrimaryQuotaBar(agyBars[0]), true);
    assert.equal(isPrimaryQuotaBar(agyBars[2]), false);
    assert.equal(isPrimaryQuotaBar({ focusTier: undefined }), true);

    const groups = groupHostQuotasForStatusBar(agyBars, { nowMs: BASE_NOW_MS, warnRemainingPct: 20 });
    const agy = groups.find((g) => g.id === "agy");
    const nativeClaude = groups.find((g) => g.id === "claude");

    assert.ok(agy, "agy group must exist");
    assert.equal(agy.bars.length, 2, "only primary Gemini bars belong in agy.bars by default");
    assert.deepEqual(
      agy.bars.map((b) => b.label),
      ["5h · Gemini", "7d · Gemini"],
    );
    assert.equal(agy.minRemainPct, 90, "exhausted secondary Claude/GPT must not drag down Gemini minRemainPct");
    assert.equal(agy.alertSeverity, null, "exhausted secondary Claude/GPT must not mark Antigravity alerted");
    assert.equal(agy.secondaryBars?.length, 1, "secondary Claude/GPT bucket must be preserved in secondaryBars");
    assert.equal(agy.secondaryBars?.[0]?.label, "7d · Claude/GPT");
    assert.equal(agy.secondaryBars?.[0]?.remainPct, 0);

    assert.ok(nativeClaude, "native claude group must exist");
    assert.equal(nativeClaude.bars.length, 1);
    assert.equal(nativeClaude.minRemainPct, 75, "native Claude must never be polluted by Antigravity Claude/GPT");
    assert.equal(nativeClaude.alertSeverity, null);

    const defaultAlerts = evaluateQuotaAlerts(agyBars, { nowMs: BASE_NOW_MS, warnRemainingPct: 20 });
    assert.equal(defaultAlerts.length, 0, "secondary exhausted bucket must fire 0 default alerts");

    const multi = aggregateMultiHostQuotas(
      [{ hostId: "host-a", hostName: "Workstation", quotas: agyBars, updatedAt: BASE_NOW_MS }],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );
    assert.equal(multi.alerts.length, 0, "multi-host default alerts must suppress secondary bucket noise");
    assert.equal(multi.bars.length, 3, "primary-only aggregated bars exclude secondary bucket");
    const multiAgy = multi.groups.find((g) => g.id === "agy");
    assert.equal(multiAgy?.bars.length, 2);
    assert.equal(multiAgy?.secondaryBars?.length, 1);
  });

  test("opt-in includeSecondaryBuckets=true surfaces secondary buckets attributed to Antigravity (never impersonating native Claude)", () => {
    const groups = groupHostQuotasForStatusBar(agyBars, {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
      includeSecondaryBuckets: true,
    });
    const agy = groups.find((g) => g.id === "agy");
    assert.equal(agy?.bars.length, 3);
    assert.equal(agy?.minRemainPct, 0);
    assert.equal(agy?.alertSeverity, "exhausted");
    assert.equal(agy?.secondaryBars, undefined);

    const alerts = evaluateQuotaAlerts(agyBars, {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
      includeSecondaryBuckets: true,
    });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.providerKey, "google", "Antigravity secondary alert must attribute to google, never native claude");
    assert.equal(alerts[0]!.providerTitle, "Antigravity");

    const multi = aggregateMultiHostQuotas(
      [{ hostId: "host-a", hostName: "Workstation", quotas: agyBars, updatedAt: BASE_NOW_MS }],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20, includeSecondaryBuckets: true },
    );
    assert.equal(multi.alerts.length, 1);
    assert.equal(multi.alerts[0]!.providerKey, "google");
    assert.equal(multi.alerts[0]!.providerTitle, "Antigravity");
  });

  test("legacy hostd snapshots without focusTier still classify Antigravity Claude/GPT as secondary and NEVER fire alerts or pollute primary bars", () => {
    const legacyClaudeGptBar = {
      provider: "claude",
      source: "agy",
      account: "al***@example.com",
      label: "7d · Claude/GPT",
      usedPct: 100,
      windowMinutes: 10_080,
      resetAt: BASE_NOW_MS + 5 * DAY_MS,
    } as AgentQuotaBar;
    const legacySourceIdBar = {
      provider: "claude",
      sourceId: "agy",
      label: "7d · Claude/GPT",
      usedPct: 100,
    };
    const legacy5hClaudeGptBar = {
      provider: "anthropic",
      source: "agy",
      label: "5h · Claude/GPT",
      usedPct: 100,
      windowMinutes: 300,
      resetAt: BASE_NOW_MS + 4 * HOUR_MS,
    } as AgentQuotaBar;
    const legacyGeminiBar: AgentQuotaBar = {
      provider: "google",
      source: "agy",
      account: "al***@example.com",
      label: "7d · Gemini",
      usedPct: 8,
      windowMinutes: 10_080,
      resetAt: BASE_NOW_MS + 6 * DAY_MS,
    };

    assert.equal(isPrimaryQuotaBar(legacyClaudeGptBar), false, "legacy Claude/GPT bar without focusTier must be secondary");
    assert.equal(isPrimaryQuotaBar(legacySourceIdBar as unknown as AgentQuotaBar), false, "legacy sourceId=agy Claude/GPT bar must be secondary");
    assert.equal(isPrimaryQuotaBar(legacy5hClaudeGptBar), false, "legacy 5h Claude/GPT bar must be secondary");
    assert.equal(isPrimaryQuotaBar(legacyGeminiBar), true, "legacy Gemini bar on agy stays primary");

    assert.equal(
      evaluateQuotaAlerts([legacyClaudeGptBar, legacy5hClaudeGptBar, legacyGeminiBar], {
        nowMs: BASE_NOW_MS,
        warnRemainingPct: 20,
      }).length,
      0,
      "exhausted legacy hostd Claude/GPT bars must emit 0 default alerts",
    );

    const summary = aggregateMultiHostQuotas(
      [
        {
          hostId: "legacy-home-mac",
          hostName: "Home Mac",
          quotas: [legacyGeminiBar, legacyClaudeGptBar, legacy5hClaudeGptBar],
          updatedAt: BASE_NOW_MS,
        },
      ],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );

    assert.equal(summary.alerts.length, 0, "multi-host summary must emit 0 alerts for legacy Claude/GPT bars");
    const agy = summary.groups.find((g) => g.id === "agy");
    assert.ok(agy, "Antigravity group must exist");
    assert.deepEqual(
      agy.bars.map((b) => b.label),
      ["7d · Gemini"],
      "primary Antigravity bars must keep ONLY Gemini",
    );
    assert.equal(agy.secondaryBars?.length, 2, "both legacy Claude/GPT bars must fold into secondaryBars");
    assert.ok(
      agy.secondaryBars?.every((b) => b.focusTier === "secondary" && b.originProvider === "antigravity"),
      "folded legacy bars must be tagged focusTier='secondary' and originProvider='antigravity'",
    );
    assert.equal(
      summary.groups.some((g) => g.id === "claude"),
      false,
      "legacy Antigravity Claude/GPT must never fabricate a native Claude group",
    );
  });
});

describe("Track 7 Protocol: partitionQuotaAccounts (folding expired & no-live-quota API keys)", () => {
  test("partitions active/switchable OAuth accounts vs 5 expired/no-quota credential cards cleanly", () => {
    const accounts: HostSubscriptionAccount[] = [
      { id: "claude-1", provider: "claude", source: "claude", status: "ok", isActive: true, switchable: true, quotaCount: 2 },
      { id: "codex-standby", provider: "openai", source: "codex", status: "expired", isActive: false, switchable: true, quotaCount: 0 },
      { id: "minimax", provider: "minimax", source: "minimax", status: "expired", quotaCount: 0, statusNote: "MiniMax Coding Plan 密钥已失效或过期" },
      { id: "deepseek", provider: "deepseek", source: "deepseek", status: "expired", quotaCount: 0, statusNote: "DeepSeek API Key 已失效或过期" },
      { id: "openrouter", provider: "openrouter", source: "openrouter", status: "expired", quotaCount: 0, statusNote: "OpenRouter API Key 已失效或过期" },
      { id: "opencode", provider: "opencode", source: "opencode", status: "no_quota_api", quotaCount: 0, statusNote: "OpenCode 已登记凭据（暂无实时额度接口）" },
      { id: "ollama-cloud", provider: "ollama-cloud", source: "opencode", status: "no_quota_api", quotaCount: 0, statusNote: "OpenCode 已登记凭据（暂无实时额度接口）" },
    ];

    const part = partitionQuotaAccounts(accounts);
    assert.deepEqual(
      part.primary.map((a) => a.id),
      ["claude-1", "codex-standby"],
      "active ok and switchable standby accounts stay front-and-center",
    );
    assert.deepEqual(
      part.folded.map((a) => a.id),
      ["minimax", "deepseek", "openrouter", "opencode", "ollama-cloud"],
      "all 5 non-switchable expired and no-quota credentials fold cleanly",
    );
    assert.equal(part.counts.total, 7);
    assert.equal(part.counts.primaryCount, 2);
    assert.equal(part.counts.foldedCount, 5);
    assert.equal(part.counts.expiredCount, 3);
    assert.equal(part.counts.noQuotaApiCount, 2);
    assert.equal(
      part.foldedSummaryLabel,
      "已过期与无实时额度凭据（5 项：3 已过期 · 2 暂无实时额度）",
    );
  });

  test("PBT (500 deterministic steps): partitionQuotaAccounts conserves every element with zero overlap", () => {
    const rng = mulberry32(0x7077_0001);
    const statuses: HostSubscriptionAccount["status"][] = [
      "ok",
      "expired",
      "no_quota_api",
      "needs_cli_upgrade",
      "error",
    ];
    for (let step = 0; step < 500; step += 1) {
      const len = Math.floor(rng() * 14);
      const list: HostSubscriptionAccount[] = Array.from({ length: len }, (_, i) => ({
        id: `acc-${step}-${i}`,
        provider: "claude",
        source: "claude",
        status: statuses[Math.floor(rng() * statuses.length)]!,
        switchable: rng() < 0.3,
        quotaCount: rng() < 0.3 ? Math.floor(rng() * 3) : 0,
      }));
      const part = partitionQuotaAccounts(list);
      assert.equal(part.primary.length + part.folded.length, list.length);
      assert.equal(part.counts.primaryCount, part.primary.length);
      assert.equal(part.counts.foldedCount, part.folded.length);
      assert.equal(part.folded.length > 0, part.foldedSummaryLabel.length > 0);
      for (const f of part.folded) {
        assert.notEqual(f.status, "ok");
        assert.notEqual(f.switchable, true);
        assert.equal(f.quotaCount, 0);
      }
    }
  });
});

describe("Track 7 Protocol: Zero-Secret Relay Boundary & Standby Probe Gate", () => {
  test("constants are centralized and sensible", () => {
    assert.equal(MAX_REGISTERED_ACCOUNTS_PER_PROVIDER, 32);
    assert.equal(MAX_TOTAL_REGISTERED_ACCOUNTS, 64);
    assert.equal(STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS, 180_000);
    assert.equal(STANDBY_ACCOUNT_STAGGER_MS, 2_000);
    assert.equal(ACCOUNT_RETRY_AFTER_MIN_MS, 300_000);
  });

  test("sanitizeRegisteredAccountView & assertZeroSecretRegisteredAccountView block all secret shapes and raw emails", () => {
    const fakeJwt = [
      Buffer.from('{"alg":"HS256"}').toString("base64url"),
      Buffer.from('{"sub":"1234567890"}').toString("base64url"),
      "signature123456",
    ].join(".");
    const fakeAntKey = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz1234567890"].join("-");
    const fakeProjKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234567890"].join("-");
    const fakeGoogleTok = ["ya29", "a0AfH6SMC_abcdefghijklmnop1234567890"].join(".");
    const fakeGhTok = ["gho", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const fakeRefreshTok = ["1//0g", "refresh_token_secret_payload_123456789"].join("_");
    const secrets = [
      `Bearer ${fakeJwt}`,
      fakeAntKey,
      fakeProjKey,
      fakeGoogleTok,
      fakeGhTok,
      fakeRefreshTok,
    ];
    for (const s of secrets) {
      assert.equal(isSecretLikeAccountString(s), true, `must flag secret: ${s.slice(0, 12)}`);
      assert.equal(sanitizeRegisteredAccountLabel(s), undefined);
    }

    assert.equal(containsRawEmail("alice.smith@example.com"), true);
    assert.equal(containsRawEmail("al***@example.com"), false);

    const dirtyPlanSecret = ["sk", "ant", "api03", "secretvalue1234567890"].join("-");
    const dirty: RegisteredAccountView = {
      id: "slot-1",
      provider: "claude",
      accountKey: "abcdef0123456789",
      label: "alice.smith@example.com",
      maskedEmail: "alice.smith@example.com",
      plan: `Max ${dirtyPlanSecret}`,
      isActive: true,
      switchable: true,
      status: "ok",
      statusNote: `Failed Bearer ${fakeJwt} for bob.jones@corp.example`,
      lastSeenAt: BASE_NOW_MS,
    };

    const dirtyAudit = assertZeroSecretRegisteredAccountView(dirty);
    assert.equal(dirtyAudit.ok, false, "unsanitized view must fail zero-secret audit");

    const clean = sanitizeRegisteredAccountView(dirty);
    assert.equal(clean.maskedEmail, "al***@example.com");
    assert.equal(clean.label, "al***@example.com");
    assert.equal(JSON.stringify(clean).includes("alice.smith@example.com"), false);
    assert.equal(JSON.stringify(clean).includes("bob.jones@corp.example"), false);
    assert.equal(JSON.stringify(clean).includes(["sk", "ant", ""].join("-")), false);
    assert.equal(JSON.stringify(clean).includes(fakeJwt.slice(0, 8)), false);

    const cleanAudit = assertZeroSecretRegisteredAccountView(clean);
    assert.deepEqual(cleanAudit.violations, [], "sanitized view must pass zero-secret audit with 0 violations");

    const forbiddenKeyAudit = assertZeroSecretRegisteredAccountView({
      ...clean,
      refresh_token: ["1//0g", "secret_refresh"].join("_"),
    });
    assert.equal(forbiddenKeyAudit.ok, false, "forbidden secret keys must always fail audit");
  });

  test("shouldSkipStandbyQuotaProbe skips exhausted accounts before resetAt and respects 429 & credHash breakers", () => {
    const resetAt = BASE_NOW_MS + 2 * HOUR_MS;
    const exhaustedSkip = shouldSkipStandbyQuotaProbe(
      { primaryRemainPct: 0, primaryResetAt: resetAt, status: "cooldown" },
      BASE_NOW_MS,
    );
    assert.equal(exhaustedSkip.skip, true);
    assert.equal(exhaustedSkip.reason, "cooldown_local_countdown");

    const afterReset = shouldSkipStandbyQuotaProbe(
      { primaryRemainPct: 0, primaryResetAt: resetAt, status: "cooldown" },
      resetAt,
    );
    assert.equal(afterReset.skip, false, "once now >= resetAt, standby account becomes eligible again");

    const retryAfterSkip = shouldSkipStandbyQuotaProbe(
      { primaryRemainPct: 80, status: "ok" },
      BASE_NOW_MS,
      { retryAfterUntilMs: BASE_NOW_MS + ACCOUNT_RETRY_AFTER_MIN_MS },
    );
    assert.equal(retryAfterSkip.skip, true);
    assert.equal(retryAfterSkip.reason, "retry_after");

    const credHashSkip = shouldSkipStandbyQuotaProbe(
      { primaryRemainPct: 80, status: "expired" },
      BASE_NOW_MS,
      { credHash: "hash-a", rejectedCredHash: "hash-a" },
    );
    assert.equal(credHashSkip.skip, true);
    assert.equal(credHashSkip.reason, "rejected_cred_hash");

    const credHashRotated = shouldSkipStandbyQuotaProbe(
      { primaryRemainPct: 80, status: "expired" },
      BASE_NOW_MS,
      { credHash: "hash-b", rejectedCredHash: "hash-a" },
    );
    assert.equal(credHashRotated.skip, false, "rotated credential hash clears 401/403 circuit breaker");
  });
});
