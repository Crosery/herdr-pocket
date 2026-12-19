import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  aggregateMultiHostQuotas,
  evaluateQuotaAlerts,
  groupHostQuotasForStatusBar,
  isPrimaryQuotaBar,
  selectStatusChipWindows,
  type AgentQuotaBar,
  type MultiHostQuotaInput,
} from "../src/index.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0);
const WINDOW_5H_MIN = 300;
const WINDOW_7D_MIN = 10_080;
const PBT_TRIALS = 200;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("AGY false '已用完' quota regression: secondary pools, multi-device mixed versions & stale post-reset guard", () => {
  test("mixed new + legacy 2-device aggregation shows AGY 5h 80% + 周 7% (exhausted: false) and NEVER 周 已用完", () => {
    const newHostQuotas: AgentQuotaBar[] = [
      {
        provider: "google",
        source: "agy",
        originProvider: "antigravity",
        focusTier: "primary",
        account: "us***@example.com",
        label: "5h · Gemini",
        usedPct: 20, // 80% remaining
        windowMinutes: WINDOW_5H_MIN,
        resetAt: BASE_NOW_MS + 3 * HOUR_MS,
      },
      {
        provider: "google",
        source: "agy",
        originProvider: "antigravity",
        focusTier: "primary",
        account: "us***@example.com",
        label: "7d · Gemini",
        usedPct: 93, // 7% remaining
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
      {
        provider: "claude",
        source: "agy",
        originProvider: "antigravity",
        focusTier: "secondary",
        account: "us***@example.com",
        label: "7d · Claude/GPT",
        usedPct: 100, // 0% remaining — secondary pool only!
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
    ];

    // Legacy hostd / OMP / Pi snapshots without focusTier
    const legacyHostQuotas: AgentQuotaBar[] = [
      {
        provider: "google",
        source: "agy",
        account: "us***@example.com",
        label: "5h · Gemini",
        usedPct: 20,
        windowMinutes: WINDOW_5H_MIN,
        resetAt: BASE_NOW_MS + 3 * HOUR_MS,
      },
      {
        provider: "google",
        source: "agy",
        account: "us***@example.com",
        label: "7d · Gemini",
        usedPct: 93,
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
      {
        provider: "claude",
        source: "agy",
        account: "us***@example.com",
        label: "7d · Claude/GPT",
        usedPct: 100,
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
      {
        provider: "antigravity-claude",
        source: "omp",
        account: "us***@example.com",
        label: "7d",
        usedPct: 100,
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
      {
        provider: "google-antigravity",
        source: "pi",
        account: "us***@example.com",
        label: "7d · 3P",
        usedPct: 100,
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
    ];

    const multi = aggregateMultiHostQuotas(
      [
        {
          hostId: "host-new",
          hostName: "Workstation A",
          quotas: newHostQuotas,
          updatedAt: BASE_NOW_MS,
        },
        {
          hostId: "host-legacy",
          hostName: "Workstation B",
          quotas: legacyHostQuotas,
          updatedAt: BASE_NOW_MS - 10_000,
        },
      ],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );

    const agy = multi.groups.find((g) => g.id === "agy");
    assert.ok(agy, "expected aggregated AGY group");
    assert.deepEqual(
      agy.hostNames?.sort(),
      ["Workstation A", "Workstation B"],
      "both devices should merge under one AGY group",
    );
    assert.equal(agy.minRemainPct, 7, "primary Gemini 7d remaining must stay 7% (not dragged to 0% by Claude/GPT/3P)");
    assert.equal(agy.alertSeverity, "critical", "7% remaining is critical, NEVER exhausted");

    const chipWindows = selectStatusChipWindows(agy);
    assert.equal(chipWindows.length, 2);
    assert.equal(chipWindows[0]!.tag, "5h");
    assert.equal(chipWindows[0]!.remainPct, 80);
    assert.equal(chipWindows[0]!.exhausted, false);
    assert.equal(chipWindows[1]!.tag, "周");
    assert.equal(chipWindows[1]!.remainPct, 7);
    assert.equal(chipWindows[1]!.exhausted, false, "AGY weekly chip must NEVER show 已用完 while Gemini has 7% left");

    assert.equal(
      multi.alerts.some((a) => a.severity === "exhausted"),
      false,
      "secondary 0% pools must NEVER trigger exhausted alerts",
    );
    assert.ok((agy.secondaryBars?.length ?? 0) >= 1, "secondary pools remain preserved for optional inspection");
  });

  test("hardened isPrimaryQuotaBar classifies all omp/pi/legacy Antigravity non-Gemini / Claude / GPT / 3P buckets as secondary", () => {
    const secondarySamples: AgentQuotaBar[] = [
      { provider: "antigravity-claude", source: "omp", label: "7d", usedPct: 100 },
      { provider: "antigravity-claude", source: "pi", label: "Weekly", usedPct: 100 },
      { provider: "antigravity-gpt", source: "omp", label: "5h", usedPct: 100 },
      { provider: "antigravity-3p", source: "pi", label: "7d", usedPct: 100 },
      { provider: "google-antigravity", source: "omp", label: "7d · Claude", usedPct: 100 },
      { provider: "google-antigravity", source: "omp", label: "7d · GPT", usedPct: 100 },
      { provider: "google-antigravity", source: "pi", label: "7d · 3P", usedPct: 100 },
      { provider: "google-antigravity", source: "omp", label: "7d · Third-Party", usedPct: 100 },
      { provider: "claude", source: "agy", label: "7d", usedPct: 100 },
      { provider: "other", source: "agy", label: "Weekly", usedPct: 100 },
    ];
    for (const bar of secondarySamples) {
      assert.equal(
        isPrimaryQuotaBar(bar),
        false,
        `expected secondary classification for ${JSON.stringify(bar)}`,
      );
    }

    // Native primary bars and Antigravity Gemini bars MUST remain primary
    const primarySamples: AgentQuotaBar[] = [
      { provider: "google", source: "agy", label: "5h · Gemini", usedPct: 20 },
      { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 93 },
      { provider: "google-antigravity", source: "omp", label: "7d · Gemini", usedPct: 93 },
      { provider: "google-antigravity", source: "omp", label: "7d", usedPct: 40 },
      { provider: "claude", source: "claude", label: "5h窗口", usedPct: 50 },
      { provider: "claude", source: "omp", label: "7d · Claude", usedPct: 50 },
      { provider: "openai", source: "codex", label: "5h窗口", usedPct: 30 },
    ];
    for (const bar of primarySamples) {
      assert.equal(
        isPrimaryQuotaBar(bar),
        true,
        `expected primary classification for ${JSON.stringify(bar)}`,
      );
    }
  });

  test("stale post-reset exhausted bars (remainPct <= 0 && resetAt <= nowMs) do not trigger false exhausted alerts or 已用完 badges", () => {
    const expiredResetAt = BASE_NOW_MS - 5 * 60_000;
    const futureResetAt = BASE_NOW_MS + 3 * HOUR_MS;

    const staleExhaustedBar: AgentQuotaBar = {
      provider: "google",
      source: "agy",
      focusTier: "primary",
      originProvider: "antigravity",
      account: "us***@example.com",
      label: "7d · Gemini",
      usedPct: 100,
      windowMinutes: WINDOW_7D_MIN,
      resetAt: expiredResetAt,
    };
    const live5hBar: AgentQuotaBar = {
      provider: "google",
      source: "agy",
      focusTier: "primary",
      originProvider: "antigravity",
      account: "us***@example.com",
      label: "5h · Gemini",
      usedPct: 20,
      windowMinutes: WINDOW_5H_MIN,
      resetAt: futureResetAt,
    };

    // 1. No false exhausted alert on expired cached bar
    const alerts = evaluateQuotaAlerts([staleExhaustedBar, live5hBar], {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
    });
    assert.equal(alerts.length, 0, "already-expired post-reset 0% bar must not fire false exhausted alert");

    // 2. Group marks bar stale, suppresses exhausted alertSeverity, and chip marks exhausted=false
    const groups = groupHostQuotasForStatusBar([staleExhaustedBar, live5hBar], {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
    });
    const agy = groups.find((g) => g.id === "agy");
    assert.ok(agy);
    assert.equal(agy.alertSeverity, null, "stale post-reset bar must not mark group alertSeverity as exhausted");
    const weeklyBar = agy.bars.find((b) => b.label === "7d · Gemini");
    assert.equal(weeklyBar?.stale, true);
    assert.equal(weeklyBar?.resetText, "即将重置");

    const chipWins = selectStatusChipWindows(agy);
    const chipWeek = chipWins.find((w) => w.kind === "week");
    assert.ok(chipWeek);
    assert.equal(chipWeek.exhausted, false, "post-reset stale 0% bar awaiting refresh must not render 已用完");

    // 3. When both a live non-stale weekly bar (7% left) and a stale expired 0% bar exist, chip picks live 7%
    const liveWeeklyBar: AgentQuotaBar = {
      ...staleExhaustedBar,
      label: "7d · Gemini Pro",
      usedPct: 93,
      resetAt: BASE_NOW_MS + 5 * DAY_MS,
    };
    const mixedGroups = groupHostQuotasForStatusBar([staleExhaustedBar, liveWeeklyBar, live5hBar], {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
    });
    const mixedChip = selectStatusChipWindows(mixedGroups[0]!);
    const mixedWeek = mixedChip.find((w) => w.kind === "week");
    assert.equal(mixedWeek?.remainPct, 7, "live weekly bar must beat stale post-reset 0% bar");
    assert.equal(mixedWeek?.exhausted, false);
  });

  test("PBT (200 seeded multi-host runs): secondary 100%-used Antigravity pools never pollute primary AGY chip or fire exhausted alerts", () => {
    const rng = mulberry32(0x0343_a970);
    const secondaryVariants: Array<Pick<AgentQuotaBar, "provider" | "source" | "label">> = [
      { provider: "claude", source: "agy", label: "7d · Claude/GPT" },
      { provider: "antigravity-claude", source: "omp", label: "7d" },
      { provider: "antigravity-gpt", source: "pi", label: "5h" },
      { provider: "google-antigravity", source: "omp", label: "7d · Claude" },
      { provider: "google-antigravity", source: "pi", label: "7d · 3P" },
      { provider: "anthropic", source: "agy", label: "Weekly" },
    ];

    for (let trial = 0; trial < PBT_TRIALS; trial += 1) {
      const gemini5hRemain = 15 + Math.floor(rng() * 80); // 15..94%
      const gemini7dRemain = 5 + Math.floor(rng() * 85); // 5..89%
      const secCount = 1 + Math.floor(rng() * secondaryVariants.length);

      const hostAQuotas: AgentQuotaBar[] = [
        {
          provider: "google",
          source: "agy",
          focusTier: "primary",
          originProvider: "antigravity",
          account: "al***@example.com",
          label: "5h · Gemini",
          usedPct: 100 - gemini5hRemain,
          windowMinutes: WINDOW_5H_MIN,
          resetAt: BASE_NOW_MS + 2 * HOUR_MS,
        },
        {
          provider: "google",
          source: "agy",
          focusTier: "primary",
          originProvider: "antigravity",
          account: "al***@example.com",
          label: "7d · Gemini",
          usedPct: 100 - gemini7dRemain,
          windowMinutes: WINDOW_7D_MIN,
          resetAt: BASE_NOW_MS + 4 * DAY_MS,
        },
      ];

      const hostBQuotas: AgentQuotaBar[] = [];
      for (let i = 0; i < secCount; i += 1) {
        const variant = secondaryVariants[Math.floor(rng() * secondaryVariants.length)]!;
        hostBQuotas.push({
          ...variant,
          account: "al***@example.com",
          usedPct: 100,
          windowMinutes: WINDOW_7D_MIN,
          resetAt: BASE_NOW_MS + 4 * DAY_MS,
        });
      }

      const inputs: MultiHostQuotaInput[] =
        rng() < 0.5
          ? [
              { hostId: "h1", hostName: "Node 1", quotas: hostAQuotas, updatedAt: BASE_NOW_MS },
              { hostId: "h2", hostName: "Node 2", quotas: hostBQuotas, updatedAt: BASE_NOW_MS - 500 },
            ]
          : [
              { hostId: "h2", hostName: "Node 2", quotas: hostBQuotas, updatedAt: BASE_NOW_MS - 500 },
              { hostId: "h1", hostName: "Node 1", quotas: hostAQuotas, updatedAt: BASE_NOW_MS },
            ];

      const agg = aggregateMultiHostQuotas(inputs, { nowMs: BASE_NOW_MS, warnRemainingPct: 20 });
      const agy = agg.groups.find((g) => g.id === "agy");
      assert.ok(agy, `trial ${trial}: expected AGY group`);
      const wins = selectStatusChipWindows(agy);
      assert.equal(wins.length, 2, `trial ${trial}: expected 5h + 周 windows`);
      assert.equal(wins[0]!.remainPct, gemini5hRemain, `trial ${trial}: 5h remain polluted`);
      assert.equal(wins[1]!.remainPct, gemini7dRemain, `trial ${trial}: 7d remain polluted`);
      assert.equal(wins[0]!.exhausted, false);
      assert.equal(wins[1]!.exhausted, false);
      assert.equal(
        agg.alerts.some((a) => a.severity === "exhausted"),
        false,
        `trial ${trial}: secondary 100% pools must never fire exhausted alerts`,
      );
    }
  });
});
