import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  aggregateMultiHostQuotas,
  selectStatusChipWindows,
} from "@herdr-pocket/protocol";
import { parseAgyUsageJson } from "../src/usage.ts";

const BASE_NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0);
const RESET_5H_ISO = new Date(BASE_NOW_MS + 3 * 3_600_000).toISOString();
const RESET_7D_ISO = new Date(BASE_NOW_MS + 5 * 86_400_000).toISOString();

describe("parseAgyUsageJson disabled bucket regression", () => {
  test("skips disabled buckets (disabled:true, enabled:false, status:'disabled') and preserves real Gemini 5h 80% / 7d 7% + secondary Claude/GPT", () => {
    const realPayload = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          account: "alice.dev@example.com",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  name: "Five Hour Limit Remaining",
                  remaining_fraction: 0.8,
                  reset_time: RESET_5H_ISO,
                },
                {
                  name: "Weekly Limit Remaining",
                  remaining_fraction: 0.07,
                  reset_time: RESET_7D_ISO,
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  name: "Five Hour Limit Remaining",
                  disabled: true,
                  remaining_fraction: 1,
                },
                {
                  name: "Weekly Limit Remaining",
                  remaining_fraction: 0,
                  reset_time: RESET_7D_ISO,
                },
                {
                  name: "Daily Limit Remaining",
                  enabled: false,
                  remaining_fraction: 0,
                },
                {
                  name: "Monthly Limit Remaining",
                  status: "disabled",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const bars = parseAgyUsageJson(realPayload);
    assert.equal(bars.length, 3, "must skip all 3 disabled buckets and keep only the 3 active buckets");
    assert.equal(
      bars.some((b) => b.label === "5h · Claude/GPT"),
      false,
      "disabled 5h Claude/GPT bucket must NEVER be emitted as 100% or 0%",
    );
    assert.equal(
      bars.some((b) => b.label.startsWith("24h") || b.label.startsWith("30d")),
      false,
      "enabled:false and status:'disabled' buckets must be skipped",
    );

    const gem5h = bars.find((b) => b.label === "5h · Gemini");
    const gem7d = bars.find((b) => b.label === "7d · Gemini");
    const claude7d = bars.find((b) => b.label === "7d · Claude/GPT");
    assert.ok(gem5h && gem7d && claude7d);
    assert.equal(gem5h.usedPct, 20);
    assert.equal(gem5h.focusTier, "primary");
    assert.equal(gem7d.usedPct, 93);
    assert.equal(gem7d.focusTier, "primary");
    assert.equal(claude7d.usedPct, 100);
    assert.equal(claude7d.focusTier, "secondary");
    assert.equal(gem5h.account, "al***@example.com");

    // End-to-end aggregation + bottom status chip verification
    const agg = aggregateMultiHostQuotas(
      [
        {
          hostId: "host-1",
          hostName: "Dev Mac",
          quotas: bars,
          updatedAt: BASE_NOW_MS,
        },
      ],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );
    const agy = agg.groups.find((g) => g.id === "agy");
    assert.ok(agy);
    const chipWins = selectStatusChipWindows(agy);
    assert.deepEqual(
      chipWins.map((w) => ({ tag: w.tag, remainPct: w.remainPct, exhausted: w.exhausted })),
      [
        { tag: "5h", remainPct: 80, exhausted: false },
        { tag: "周", remainPct: 7, exhausted: false },
      ],
    );
    assert.equal(
      agg.alerts.some((a) => a.severity === "exhausted"),
      false,
      "secondary 0% Claude/GPT bucket must not fire exhausted alert",
    );
  });

  test("TSV response fallback skips 'disabled' rows cleanly without emitting fake percentages", () => {
    const tsvPayload = JSON.stringify({
      status: "SUCCESS",
      response: [
        `Gemini Models\tFive Hour Limit Remaining\t80%\t${RESET_5H_ISO}`,
        `Gemini Models\tWeekly Limit Remaining\t7%\t${RESET_7D_ISO}`,
        `Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t`,
        `Claude and GPT models\tWeekly Limit Remaining\t0%\t${RESET_7D_ISO}`,
      ].join("\n"),
    });

    const bars = parseAgyUsageJson(tsvPayload);
    assert.equal(bars.length, 3);
    assert.equal(bars.some((b) => b.label === "5h · Claude/GPT"), false);
    assert.equal(bars.find((b) => b.label === "5h · Gemini")?.usedPct, 20);
    assert.equal(bars.find((b) => b.label === "7d · Gemini")?.usedPct, 93);
    assert.equal(bars.find((b) => b.label === "7d · Claude/GPT")?.focusTier, "secondary");
  });
});
