import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AUTO_SWITCH_COOLDOWN_MS,
  AUTO_SWITCH_MIN_REMAIN_PCT,
  buildQuotaRecoveryActionCard,
  classifyQuotaRecoveryEligibility,
  getPausedAccountIds,
  isAutoSwitchEnabledForProvider,
  managedProviderForHarness,
  normalizeAutoAccountSwitchPolicy,
  pickBestSwitchableAccount,
  validateCompactActionCard,
  type AccountRecoveryCandidate,
  type Agent,
} from "../src/index.ts";

const HOUR_MS = 3_600_000;
const BASE_NOW = Date.UTC(2026, 11, 30, 16, 0, 0);

function makeCandidate(overrides: Partial<AccountRecoveryCandidate> & { id: string }): AccountRecoveryCandidate {
  return {
    provider: "google",
    accountKey: `key-${overrides.id}`,
    label: `ac***@example.com`,
    isActive: false,
    switchable: true,
    slotAvailable: true,
    status: "ok",
    lastSeenAt: BASE_NOW - 10_000,
    lastProbedAt: BASE_NOW - 5_000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev1/hc:t1",
    deviceId: "dev1",
    source: "hc",
    localId: "t1",
    harness: "agy",
    title: "Session 1",
    status: "idle",
    isShell: false,
    sessionKey: "antigravity:sess-1",
    programPid: 1001,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("pickBestSwitchableAccount deterministic ranking & weekly cap invariants", () => {
  test("skips active, 0% cooling, 429 retry-after, 401 expired, signed_out, missing slot, and weekly-capped slots", () => {
    const accounts: AccountRecoveryCandidate[] = [
      makeCandidate({ id: "active", isActive: true, primaryRemainPct: 99 }),
      makeCandidate({ id: "zero-cooling", primaryRemainPct: 0, primaryResetAt: BASE_NOW + HOUR_MS, status: "cooldown" }),
      makeCandidate({ id: "rate-limited", primaryRemainPct: 90, retryAfterUntilMs: BASE_NOW + 60_000 }),
      makeCandidate({ id: "expired-401", primaryRemainPct: 95, status: "expired" }),
      makeCandidate({ id: "signed-out", primaryRemainPct: 95, status: "signed_out" }),
      makeCandidate({ id: "missing-slot", primaryRemainPct: 95, slotAvailable: false }),
      // 5h looks high (92%) but weekly 7d bar is 0% with future reset -> capped at 0% and skipped!
      makeCandidate({
        id: "weekly-exhausted",
        primaryRemainPct: 92,
        quotaBars: [
          { provider: "google", label: "5h窗口", usedPct: 8, resetAt: BASE_NOW + 2 * HOUR_MS, windowMinutes: 300 },
          { provider: "google", label: "周额度", usedPct: 100, resetAt: BASE_NOW + 48 * HOUR_MS, windowMinutes: 10_080 },
        ],
      }),
      // 5h = 80%, 7d = 30% -> effective 30%
      makeCandidate({
        id: "weekly-tight",
        primaryRemainPct: 80,
        quotaBars: [
          { provider: "google", label: "5h窗口", usedPct: 20, windowMinutes: 300 },
          { provider: "google", label: "周额度", usedPct: 70, windowMinutes: 10_080 },
        ],
      }),
      // 5h = 65%, 7d = 90% -> effective 65% (winner!)
      makeCandidate({
        id: "best-balanced",
        primaryRemainPct: 65,
        quotaBars: [
          { provider: "google", label: "5h窗口", usedPct: 35, windowMinutes: 300 },
          { provider: "google", label: "周额度", usedPct: 10, windowMinutes: 10_080 },
        ],
      }),
    ];

    const picked = pickBestSwitchableAccount(accounts, { provider: "google", nowMs: BASE_NOW });
    assert.equal(picked.ok, true);
    if (picked.ok) {
      assert.equal(picked.candidate.id, "best-balanced");
      assert.equal(picked.reason, "highest_known_quota");
      assert.equal(picked.effectiveRemainPct, 65);
      assert.equal(picked.needsProbe, false);
    }
  });

  test("tie-breaks equal effective remaining % by weekly headroom, then fresher lastProbedAt", () => {
    const accounts: AccountRecoveryCandidate[] = [
      makeCandidate({
        id: "tie-older",
        primaryRemainPct: 70,
        lastProbedAt: BASE_NOW - 60_000,
        quotaBars: [
          { provider: "google", label: "5h", usedPct: 30, windowMinutes: 300 },
          { provider: "google", label: "7d", usedPct: 10, windowMinutes: 10_080 },
        ],
      }),
      makeCandidate({
        id: "tie-fresher",
        primaryRemainPct: 70,
        lastProbedAt: BASE_NOW - 1_000,
        quotaBars: [
          { provider: "google", label: "5h", usedPct: 30, windowMinutes: 300 },
          { provider: "google", label: "7d", usedPct: 10, windowMinutes: 10_080 },
        ],
      }),
      makeCandidate({
        id: "tie-lower-weekly",
        primaryRemainPct: 70,
        lastProbedAt: BASE_NOW,
        quotaBars: [
          { provider: "google", label: "5h", usedPct: 30, windowMinutes: 300 },
          { provider: "google", label: "7d", usedPct: 25, windowMinutes: 10_080 },
        ],
      }),
    ];

    const picked = pickBestSwitchableAccount(accounts, { provider: "google", nowMs: BASE_NOW });
    assert.equal(picked.ok, true);
    if (picked.ok) assert.equal(picked.candidate.id, "tie-fresher");
  });

  test("prefers resetElapsed (needsProbe) over unprobed when no known positive slot exists, and honestly returns no_available_account + earliest reset when empty", () => {
    const withElapsed = pickBestSwitchableAccount(
      [
        makeCandidate({ id: "unprobed", status: "unprobed", lastSeenAt: BASE_NOW }),
        makeCandidate({ id: "elapsed", status: "cooldown", primaryRemainPct: 0, primaryResetAt: BASE_NOW - 5_000, resetElapsed: true }),
      ],
      { provider: "google", nowMs: BASE_NOW },
    );
    assert.equal(withElapsed.ok, true);
    if (withElapsed.ok) {
      assert.equal(withElapsed.candidate.id, "elapsed");
      assert.equal(withElapsed.reason, "reset_elapsed_needs_probe");
      assert.equal(withElapsed.needsProbe, true);
    }

    const earliest = BASE_NOW + 25 * 60_000;
    const exhausted = pickBestSwitchableAccount(
      [
        makeCandidate({ id: "a", isActive: true, primaryRemainPct: 0, primaryResetAt: BASE_NOW + 90 * 60_000, status: "exhausted" }),
        makeCandidate({ id: "b", primaryRemainPct: 0, primaryResetAt: earliest, status: "cooldown" }),
        makeCandidate({ id: "c", status: "expired" }),
      ],
      { provider: "google", nowMs: BASE_NOW },
    );
    assert.equal(exhausted.ok, false);
    if (!exhausted.ok) {
      assert.equal(exhausted.errorCode, "no_available_account");
      assert.equal(exhausted.earliestResetAt, earliest);
    }
  });

  test("honors pausedAccountIds only during auto-switch while allowing manual selection", () => {
    const accounts = [
      makeCandidate({ id: "paused-high", primaryRemainPct: 95 }),
      makeCandidate({ id: "normal-mid", primaryRemainPct: 55 }),
    ];
    const autoPick = pickBestSwitchableAccount(accounts, {
      provider: "google",
      nowMs: BASE_NOW,
      minRemainPct: AUTO_SWITCH_MIN_REMAIN_PCT,
      pausedAccountIds: ["paused-high"],
      isAutoSwitch: true,
    });
    assert.equal(autoPick.ok, true);
    if (autoPick.ok) assert.equal(autoPick.candidate.id, "normal-mid");

    const manualPick = pickBestSwitchableAccount(accounts, {
      provider: "google",
      nowMs: BASE_NOW,
      pausedAccountIds: ["paused-high"],
      isAutoSwitch: false,
    });
    assert.equal(manualPick.ok, true);
    if (manualPick.ok) assert.equal(manualPick.candidate.id, "paused-high");
  });

  test("seeded property-based invariant across 120 randomized pools", () => {
    const rng = makeSeededRng(20261230);
    const statuses: AccountRecoveryCandidate["status"][] = ["ok", "exhausted", "cooldown", "expired", "unprobed", "signed_out", "error"];
    for (let trial = 0; trial < 120; trial += 1) {
      const count = 1 + Math.floor(rng() * 10);
      const pool: AccountRecoveryCandidate[] = [];
      for (let i = 0; i < count; i += 1) {
        const st = statuses[Math.floor(rng() * statuses.length)]!;
        const remain = rng() < 0.25 ? undefined : Math.floor(rng() * 101);
        const resetAt = rng() < 0.5 ? BASE_NOW + Math.floor((rng() - 0.3) * 4 * HOUR_MS) : undefined;
        pool.push(
          makeCandidate({
            id: `slot-${trial}-${i}`,
            provider: rng() < 0.8 ? "google" : "codex",
            isActive: i === 0 && rng() < 0.7,
            switchable: rng() > 0.15,
            slotAvailable: rng() > 0.1,
            status: st,
            ...(remain !== undefined ? { primaryRemainPct: remain } : {}),
            ...(resetAt !== undefined ? { primaryResetAt: resetAt } : {}),
            ...(rng() < 0.15 ? { retryAfterUntilMs: BASE_NOW + 60_000 } : {}),
            lastProbedAt: BASE_NOW - Math.floor(rng() * 100_000),
          }),
        );
      }
      const res = pickBestSwitchableAccount(pool, { provider: "google", nowMs: BASE_NOW, minRemainPct: 10 });
      if (res.ok) {
        const c = res.candidate;
        assert.equal(c.provider, "google");
        assert.equal(c.isActive, false);
        assert.equal(c.switchable, true);
        assert.notEqual(c.slotAvailable, false);
        assert.notEqual(c.status, "expired");
        assert.notEqual(c.status, "signed_out");
        assert.ok(!c.retryAfterUntilMs || c.retryAfterUntilMs <= BASE_NOW);
        if (res.reason === "highest_known_quota") {
          assert.ok((res.effectiveRemainPct ?? 0) >= 10);
        }
      } else {
        assert.equal(res.errorCode, "no_available_account");
      }
    }
  });
});

describe("classifyQuotaRecoveryEligibility hard health protection", () => {
  test("never interrupts healthy working sessions, active subagent/swarm sessions, or sessions already started after lastSwitchAt", () => {
    const switchAt = BASE_NOW - 10_000;
    const healthyWorking = classifyQuotaRecoveryEligibility({
      agent: makeAgent({ status: "working" }),
      provider: "google",
      scope: "all_stale_provider",
      programStartedAt: switchAt - 60_000,
      lastSwitchAt: switchAt,
    });
    assert.deepEqual(healthyWorking, { eligible: false, skipReason: "healthy_working" });

    const activeSwarm = classifyQuotaRecoveryEligibility({
      agent: makeAgent({ status: "working", subagentsWorking: 2 }),
      provider: "google",
      scope: "quota_stuck_only",
      hasInlineQuotaError: true,
      programStartedAt: switchAt - 60_000,
      lastSwitchAt: switchAt,
    });
    assert.deepEqual(activeSwarm, { eligible: false, skipReason: "active_subagents_or_swarm" });

    const alreadyOnNew = classifyQuotaRecoveryEligibility({
      agent: makeAgent({ status: "idle" }),
      provider: "google",
      scope: "all_stale_provider",
      programStartedAt: switchAt + 500,
      lastSwitchAt: switchAt,
    });
    assert.deepEqual(alreadyOnNew, { eligible: false, skipReason: "already_on_new_account" });

    const stuckInline = classifyQuotaRecoveryEligibility({
      agent: makeAgent({ status: "working" }),
      provider: "google",
      scope: "quota_stuck_only",
      hasInlineQuotaError: true,
      programStartedAt: switchAt - 60_000,
      lastSwitchAt: switchAt,
    });
    assert.deepEqual(stuckInline, { eligible: true, reason: "inline_quota_error" });

    const erroredQuota = classifyQuotaRecoveryEligibility({
      agent: makeAgent({ status: "blocked", errored: true, statusNote: "Quota exhausted until 18:00" }),
      provider: "google",
      scope: "quota_stuck_only",
      programStartedAt: switchAt - 60_000,
      lastSwitchAt: switchAt,
    });
    assert.deepEqual(erroredQuota, { eligible: true, reason: "agent_quota_errored" });
    assert.equal(managedProviderForHarness("antigravity"), "google");
    assert.equal(managedProviderForHarness("claude-code"), "claude");
    assert.equal(managedProviderForHarness("codex"), "codex");
  });
});

describe("AutoAccountSwitchPolicy & CompactActionCard validation", () => {
  test("normalizes policy bounds & pausedAccountIds cleanly", () => {
    const policy = normalizeAutoAccountSwitchPolicy(
      {
        enabled: true,
        minRemainPct: 0,
        cooldownMs: 1_000,
        autoContinue: false,
        providers: { google: true, claude: false },
        pausedAccountIds: { google: [" slot-a ", "slot-a", ""] },
      },
      BASE_NOW,
    );
    assert.equal(policy.enabled, true);
    assert.equal(policy.minRemainPct, 1);
    assert.ok(policy.cooldownMs >= 30_000 && AUTO_SWITCH_COOLDOWN_MS === 120_000);
    assert.equal(isAutoSwitchEnabledForProvider(policy, "google"), true);
    assert.equal(isAutoSwitchEnabledForProvider(policy, "claude"), false);
    assert.deepEqual(getPausedAccountIds(policy, "google"), ["slot-a"]);
  });

  test("CompactActionCard builders produce valid zero-secret cards and validator rejects secrets/raw emails", () => {
    const card = buildQuotaRecoveryActionCard({
      id: "card-1",
      provider: "google",
      mode: "completed",
      targetLabel: "ul***@example.com",
      targetRemainPct: 88,
      resumedCount: 3,
      skippedHealthyCount: 3,
      summaryText: "已切换至 ul***@example.com（剩 88%）；重拉 3 个受阻会话，跳过 3 个健康运行中会话",
      createdAt: BASE_NOW,
    });
    const validated = validateCompactActionCard(card);
    assert.equal(validated.ok, true);

    const leakedEmail = validateCompactActionCard({ ...card, title: "alice.secret@example.com 额度不足" });
    assert.equal(leakedEmail.ok, false);

    const leakedToken = validateCompactActionCard({ ...card, summary: `Bearer ${["ya29", "SecretLeakToken1234567890"].join(".")}` });
    assert.equal(leakedToken.ok, false);
  });
});
