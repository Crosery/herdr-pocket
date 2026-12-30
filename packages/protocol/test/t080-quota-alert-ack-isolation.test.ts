import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  acknowledgeQuotaAlertMap,
  aggregateMultiHostQuotas,
  buildQuotaAlertWindowKey,
  deriveQuotaIdentityKey,
  filterEligibleQuotaAlerts,
} from "../src/index.ts";

const NOW_MS = Date.parse("2026-12-30T00:00:00Z");
const TWO_HOURS_MS = 2 * 60 * 60_000;
const FIFTEEN_MIN_MS = 15 * 60_000;

describe("t080 cross-account quota alert ack isolation & anonymous bar separation", () => {
  it("isolates acks across same-mask accounts, workspaces, and reset jitter while suppressing shared account", () => {
    const keyA = deriveQuotaIdentityKey("openai", "subject-a", "ws-primary")!;
    const keyB = deriveQuotaIdentityKey("openai", "subject-b", "ws-primary")!;
    const keyAOtherWs = deriveQuotaIdentityKey("openai", "subject-a", "ws-secondary")!;
    const wsPrimary = deriveQuotaIdentityKey("ws", "ws-primary")!;
    const wsSecondary = deriveQuotaIdentityKey("ws", "ws-secondary")!;

    const makeHost = (hostId: string, account: string, accountKey: string, workspaceKey: string, resetDeltaMs = TWO_HOURS_MS) => ({
      hostId,
      hostName: `Host-${hostId}`,
      updatedAt: NOW_MS - 10_000,
      quotas: [
        {
          provider: "openai",
          source: "codex",
          account,
          accountKey,
          workspaceKey,
          label: "5h窗口",
          usedPct: 100,
          resetAt: NOW_MS + resetDeltaMs,
          windowMinutes: 300,
        },
      ],
    });

    const hostA = makeHost("A", "me***@pocket.example.com", keyA, wsPrimary);
    const ackOnlyA = acknowledgeQuotaAlertMap(
      undefined,
      aggregateMultiHostQuotas([hostA], { nowMs: NOW_MS }).alerts,
    ).next;

    // 1. Same mask, different accountKey -> acking A must leave B visible.
    const sameMaskPair = aggregateMultiHostQuotas(
      [hostA, makeHost("B", "me***@pocket.example.com", keyB, wsPrimary)],
      { nowMs: NOW_MS },
    );
    assert.equal(sameMaskPair.alerts.length, 2);
    assert.equal(filterEligibleQuotaAlerts(sameMaskPair.alerts, ackOnlyA).length, 1);

    // 2. Same account, different workspaceKey -> acking primary workspace must leave secondary visible.
    const wsPair = aggregateMultiHostQuotas(
      [hostA, makeHost("B", "me***@pocket.example.com", keyAOtherWs, wsSecondary)],
      { nowMs: NOW_MS },
    );
    assert.equal(wsPair.alerts.length, 2);
    assert.equal(filterEligibleQuotaAlerts(wsPair.alerts, ackOnlyA).length, 1);

    // 3. Distinct account within 30m reset jitter tolerance -> acking A must NOT swallow B via jitter matching.
    const jitterPair = aggregateMultiHostQuotas(
      [hostA, makeHost("B", "ot***@pocket.example.com", keyB, wsPrimary, TWO_HOURS_MS + FIFTEEN_MIN_MS)],
      { nowMs: NOW_MS },
    );
    assert.equal(jitterPair.alerts.length, 2);
    assert.equal(filterEligibleQuotaAlerts(jitterPair.alerts, ackOnlyA).length, 1);

    // 4. Shared identical account across two hosts -> acking A suppresses the merged alert completely.
    const sharedPair = aggregateMultiHostQuotas(
      [hostA, makeHost("B", "me***@pocket.example.com", keyA, wsPrimary)],
      { nowMs: NOW_MS },
    );
    assert.equal(sharedPair.alerts.length, 1);
    assert.equal(filterEligibleQuotaAlerts(sharedPair.alerts, ackOnlyA).length, 0);

    // 5. Legacy un-scoped alert keys remain backward-compatible when identity fields are omitted.
    assert.equal(
      buildQuotaAlertWindowKey({ providerKey: "openai", windowLabel: "5h窗口", resetAt: NOW_MS + TWO_HOURS_MS }),
      "openai:5h窗口:2026-12-30T02:00:00.000Z",
    );
  });

  it("keeps conflicting-window anonymous bars separate from a keyed account on the same host", () => {
    const keyA = deriveQuotaIdentityKey("openai", "subject-a", "ws-primary")!;
    const agg = aggregateMultiHostQuotas(
      [
        {
          hostId: "A",
          hostName: "Host-A",
          updatedAt: NOW_MS - 5_000,
          quotas: [
            {
              provider: "openai",
              source: "codex",
              account: "me***@pocket.example.com",
              accountKey: keyA,
              label: "5h窗口",
              usedPct: 100,
              resetAt: NOW_MS + TWO_HOURS_MS,
              windowMinutes: 300,
            },
            {
              provider: "openai",
              source: "omp",
              label: "5h窗口",
              usedPct: 10,
              resetAt: NOW_MS + TWO_HOURS_MS,
              windowMinutes: 300,
            },
          ],
        },
      ],
      { nowMs: NOW_MS },
    );
    assert.equal(agg.groups.length, 2);
    assert.deepEqual(agg.groups.map((g) => g.bars.map((b) => b.remainPct)).sort(), [[0], [90]]);
    assert.equal(agg.alerts.length, 1);
  });
});
