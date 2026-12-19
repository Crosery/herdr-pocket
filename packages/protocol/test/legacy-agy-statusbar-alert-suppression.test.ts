import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  aggregateMultiHostQuotas,
  evaluateQuotaAlerts,
  groupHostQuotasForStatusBar,
  type AgentQuotaBar,
} from "../src/index.ts";

const BASE_NOW_MS = Date.UTC(2026, 11, 19, 10, 0, 0);

describe("Legacy-hostd untagged Antigravity Claude/GPT alert suppression & primary focus", () => {
  test("untagged legacy Claude/GPT 100% bar never triggers exhausted alertSeverity in groupHostQuotasForStatusBar and is excluded from aggregateMultiHostQuotas/evaluateQuotaAlerts", () => {
    const legacyBars: AgentQuotaBar[] = [
      { provider: "claude", source: "agy", label: "7d · Claude/GPT", usedPct: 100 },
      { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 10 },
    ];

    // 1. Direct groupHostQuotasForStatusBar suppresses exhausted alertSeverity on legacy secondary bar by default
    const statusGroups = groupHostQuotasForStatusBar(legacyBars, {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
    });
    const statusAgy = statusGroups.find((g) => g.id === "agy");
    assert.ok(statusAgy, "expected agy status bar group");
    assert.notEqual(
      statusAgy.alertSeverity,
      "exhausted",
      "exhausted legacy Claude/GPT bar must NEVER mark AGY alertSeverity as exhausted by default",
    );
    assert.equal(statusAgy.alertSeverity, null);

    // Opt-in includeSecondaryBuckets still surfaces exhausted alertSeverity when explicitly requested
    const statusGroupsWithSecondary = groupHostQuotasForStatusBar(legacyBars, {
      nowMs: BASE_NOW_MS,
      warnRemainingPct: 20,
      includeSecondaryBuckets: true,
    });
    const statusAgyWithSecondary = statusGroupsWithSecondary.find((g) => g.id === "agy");
    assert.equal(statusAgyWithSecondary?.alertSeverity, "exhausted");

    // 2. Production multi-host aggregator & alert evaluator exclude legacy Claude/GPT completely from primary bars
    const alerts = evaluateQuotaAlerts(legacyBars, { nowMs: BASE_NOW_MS, warnRemainingPct: 20 });
    assert.equal(alerts.length, 0);

    const multi = aggregateMultiHostQuotas(
      [{ hostId: "legacy-host", hostName: "Legacy Host", quotas: legacyBars, updatedAt: BASE_NOW_MS }],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );
    const multiAgy = multi.groups.find((g) => g.id === "agy");
    assert.ok(multiAgy, "expected agy multi-host group");
    assert.deepEqual(
      multiAgy.bars.map((b) => b.label),
      ["7d · Gemini"],
    );
    assert.equal(multiAgy.minRemainPct, 90);
    assert.equal(multiAgy.alertSeverity, null);
    assert.equal(multi.alerts.length, 0);
  });
});
