import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveQuotaIdentityKey } from "@herdr-pocket/protocol";
import { deduplicateQuotaBars, parseOmpUsageReport } from "../src/usage.ts";

const NOW_MS = Date.parse("2026-12-30T00:00:00Z");
const TWO_HOURS_MS = 2 * 60 * 60_000;

describe("t080 omp pre-mask identity & keyed-vs-anonymous dedup isolation", () => {
  it("derives non-secret accountKey/workspaceKey before email redaction and preserves distinct same-mask OMP accounts", () => {
    const report = parseOmpUsageReport(
      JSON.stringify({
        reports: [
          {
            provider: "openai",
            account: "member-a@pocket.example.com",
            workspaceId: "ws-alpha",
            windows: [{ label: "5h窗口", usedPct: 100, resetAt: NOW_MS + TWO_HOURS_MS, windowMinutes: 300 }],
          },
          {
            provider: "openai",
            account: "member-b@pocket.example.com",
            workspaceId: "ws-alpha",
            windows: [{ label: "5h窗口", usedPct: 10, resetAt: NOW_MS + TWO_HOURS_MS, windowMinutes: 300 }],
          },
        ],
        accountsWithoutUsage: [
          { provider: "openai", email: "member-c@pocket.example.com", workspaceId: "ws-beta" },
        ],
      }),
    );

    assert.equal(report.bars.length, 2);
    assert.equal(report.bars[0]?.account, report.bars[1]?.account);
    assert.ok(report.bars[0]?.accountKey && report.bars[1]?.accountKey);
    assert.notEqual(report.bars[0]?.accountKey, report.bars[1]?.accountKey);
    assert.ok(!JSON.stringify(report).includes("member-a@pocket.example.com"));
    assert.ok(!JSON.stringify(report).includes("member-b@pocket.example.com"));
    assert.ok(!JSON.stringify(report).includes("member-c@pocket.example.com"));

    // Both forward and reverse dedup orders keep both 0% and 90% remaining.
    const fwd = deduplicateQuotaBars(report.bars);
    const rev = deduplicateQuotaBars([...report.bars].reverse());
    assert.equal(fwd.length, 2);
    assert.equal(rev.length, 2);
    assert.deepEqual(fwd.map((b) => b.usedPct).sort((x, y) => x - y), [10, 100]);
    assert.deepEqual(rev.map((b) => b.usedPct).sort((x, y) => x - y), [10, 100]);

    // Ledger account IDs are distinct even when masked labels match.
    assert.equal(new Set(report.accounts.map((a) => a.id)).size, 3);
  });

  it("omits accountKey for pre-masked inputs and prevents anonymous bars from overwriting keyed bars", () => {
    const preMasked = parseOmpUsageReport(
      JSON.stringify({
        reports: [
          {
            provider: "openai",
            account: "me***@pocket.example.com",
            windows: [{ label: "5h窗口", usedPct: 40, resetAt: NOW_MS + TWO_HOURS_MS, windowMinutes: 300 }],
          },
        ],
      }),
    );
    assert.equal(preMasked.bars.length, 1);
    assert.equal(preMasked.bars[0]?.accountKey, undefined);

    const keyedBar = {
      provider: "openai",
      source: "codex",
      account: "me***@pocket.example.com",
      accountKey: deriveQuotaIdentityKey("openai", "subject-a", "ws-standard"),
      workspaceKey: deriveQuotaIdentityKey("ws", "ws-standard"),
      label: "5h窗口",
      usedPct: 100,
      resetAt: NOW_MS + TWO_HOURS_MS,
      windowMinutes: 300,
      lastSuccessAt: NOW_MS - 30_000,
    };
    const anonBar = {
      provider: "openai",
      source: "omp",
      label: "5h窗口",
      usedPct: 10,
      resetAt: NOW_MS + TWO_HOURS_MS,
      windowMinutes: 300,
      lastSuccessAt: NOW_MS - 10_000,
    };
    const mergedForward = deduplicateQuotaBars([keyedBar, anonBar]);
    const mergedReverse = deduplicateQuotaBars([anonBar, keyedBar]);
    assert.equal(mergedForward.length, 2);
    assert.equal(mergedReverse.length, 2);
  });
});
