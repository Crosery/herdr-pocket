import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateMultiHostQuotas,
  deriveQuotaIdentityKey,
  formatQuotaResetCountdown,
  formatQuotaResetDisplay,
  sanitizeRegisteredAccountView,
  type MultiHostQuotaInput,
} from "../src/index.ts";

const NOW = Date.parse("2026-12-30T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("t079 quota identity, per-bar freshness, hostIds, post-reset & weekly constraint", () => {
  it("separates distinct accounts sharing the same email mask, distinct workspaces, and unnamed hosts while merging same real identity", () => {
    const keyA = deriveQuotaIdentityKey("openai", "member-a@pocket.example.com", "ws-standard")!;
    const keyB = deriveQuotaIdentityKey("openai", "member-b@pocket.example.com", "ws-standard")!;
    const keyASep = deriveQuotaIdentityKey("openai", "member-a@pocket.example.com", "ws-separate")!;
    assert.notEqual(keyA, keyB);
    assert.notEqual(keyA, keyASep);
    assert.equal(keyA.includes("member-a"), false);
    assert.equal(keyASep.includes("ws-separate"), false);

    // 1. Same masked label, distinct accountKey (both forward and reversed order)
    const hostLow: MultiHostQuotaInput = {
      hostId: "A", hostName: "电脑A", updatedAt: NOW - 30_000,
      quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyA, label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
      accounts: [{ id: "codex:a", provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyA, status: "ok", quotaCount: 1 }],
    };
    const hostHigh: MultiHostQuotaInput = {
      hostId: "B", hostName: "电脑B", updatedAt: NOW - 10_000,
      quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyB, label: "5h", usedPct: 10, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
      accounts: [{ id: "codex:b", provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyB, status: "ok", quotaCount: 1 }],
    };
    for (const pair of [[hostLow, hostHigh], [hostHigh, hostLow]]) {
      const agg = aggregateMultiHostQuotas(pair, { nowMs: NOW });
      assert.equal(agg.groups.length, 2);
      assert.equal(agg.accounts.length, 2);
      assert.equal(agg.alerts.length, 1);
      assert.equal(agg.alerts[0]!.remainPct, 0);
    }

    // 2. Same email, different workspaceKey -> separate groups
    const wsDiff = aggregateMultiHostQuotas([
      {
        hostId: "A", hostName: "电脑A", updatedAt: NOW - 30_000,
        quotas: [{ provider: "openai", source: "codex", account: "member-a@pocket.example.com", workspaceKey: "ws:std", label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
      },
      {
        hostId: "B", hostName: "电脑B", updatedAt: NOW - 10_000,
        quotas: [{ provider: "openai", source: "codex", account: "member-a@pocket.example.com", workspaceKey: "ws:sep", label: "5h", usedPct: 10, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
      },
    ], { nowMs: NOW });
    assert.equal(wsDiff.groups.length, 2);
    assert.equal(wsDiff.alerts.length, 1);

    // 3. Bars omit accountKey while host ledger carries distinct accountKey -> inherited cleanly
    const ledgerKeyAgg = aggregateMultiHostQuotas([
      {
        hostId: "A", hostName: "电脑A", updatedAt: NOW - 30_000,
        quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
        accounts: [{ id: "codex:a", provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: "a".repeat(16), status: "ok", quotaCount: 1 }],
      },
      {
        hostId: "B", hostName: "电脑B", updatedAt: NOW - 10_000,
        quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", label: "5h", usedPct: 10, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }],
        accounts: [{ id: "codex:b", provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: "b".repeat(16), status: "ok", quotaCount: 1 }],
      },
    ], { nowMs: NOW });
    assert.equal(ledgerKeyAgg.groups.length, 2);
    assert.equal(ledgerKeyAgg.accounts.length, 2);
    assert.equal(ledgerKeyAgg.alerts.length, 1);

    // 4. Unnamed hosts with identical windows & resetAt stay separated by device
    const unnamed = aggregateMultiHostQuotas([
      { hostId: "A", hostName: "电脑A", updatedAt: NOW - 30_000, quotas: [{ provider: "openai", source: "codex", label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
      { hostId: "B", hostName: "电脑B", updatedAt: NOW - 10_000, quotas: [{ provider: "openai", source: "codex", label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
    ], { nowMs: NOW });
    assert.equal(unnamed.groups.length, 2);

    // 5. Same real account across two duplicate-named hosts merges cleanly & exposes BOTH hostIds
    const mergedSame = aggregateMultiHostQuotas([
      { hostId: "A", hostName: "工作站", updatedAt: NOW - 30_000, quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyA, label: "5h", usedPct: 20, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
      { hostId: "B", hostName: "工作站", updatedAt: NOW - 10_000, quotas: [{ provider: "openai", source: "codex", account: "me***@pocket.example.com", accountKey: keyA, label: "5h", usedPct: 70, resetAt: NOW + HOUR, windowMinutes: 300 }] },
    ], { nowMs: NOW });
    assert.equal(mergedSame.groups.length, 1);
    assert.equal(mergedSame.groups[0]!.minRemainPct, 30);
    assert.deepEqual(mergedSame.groups[0]!.hostIds, ["A", "B"]);
    assert.deepEqual(mergedSame.groups[0]!.bars[0]!.hostIds, ["A", "B"]);
  });

  it("prefers fresh readings over newer stale caches and compares per-bar lastSuccessAt over unrelated host updatedAt", () => {
    const key = deriveQuotaIdentityKey("openai", "member-a@pocket.example.com")!;
    // Fresh 0% beats newer stale 90%
    const staleHigh = aggregateMultiHostQuotas([
      { hostId: "A", hostName: "A", updatedAt: NOW - 30_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 100, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
      { hostId: "B", hostName: "B", updatedAt: NOW - 10_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 10, stale: true, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
    ], { nowMs: NOW });
    assert.equal(staleHigh.groups[0]!.minRemainPct, 0);
    assert.equal(staleHigh.alerts.length, 1);

    // Fresh 90% beats newer stale 0%
    const staleLow = aggregateMultiHostQuotas([
      { hostId: "A", hostName: "A", updatedAt: NOW - 30_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 10, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
      { hostId: "B", hostName: "B", updatedAt: NOW - 10_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 100, stale: true, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
    ], { nowMs: NOW });
    assert.equal(staleLow.groups[0]!.minRemainPct, 90);
    assert.equal(staleLow.alerts.length, 0);

    // Per-bar lastSuccessAt beats unrelated newer host updatedAt
    const unrelatedNewer = aggregateMultiHostQuotas([
      { hostId: "A", hostName: "A", updatedAt: NOW - 30_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 100, lastSuccessAt: NOW - 30_000, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
      { hostId: "B", hostName: "B", updatedAt: NOW - 5_000, quotas: [{ provider: "openai", source: "codex", accountKey: key, label: "5h", usedPct: 10, lastSuccessAt: NOW - 120_000, resetAt: NOW + 2 * HOUR, windowMinutes: 300 }] },
    ], { nowMs: NOW });
    assert.equal(unrelatedNewer.groups[0]!.minRemainPct, 0);
    assert.equal(unrelatedNewer.alerts.length, 1);
  });

  it("formats elapsed reset honestly, annotates weekly effective constraint, and sanitizes separated retryAfterUntilMs", () => {
    assert.equal(formatQuotaResetCountdown(NOW - HOUR, NOW), "已过重置");
    assert.equal(formatQuotaResetCountdown(NOW - 5 * MIN, NOW), "即将重置");
    assert.equal(formatQuotaResetDisplay(NOW - 2 * MIN, NOW), "已过重置 · 待刷新");
    assert.equal(formatQuotaResetDisplay(NOW + 2 * HOUR, NOW), "2h 后重置");

    const weekly = aggregateMultiHostQuotas([{
      hostId: "A", hostName: "A", updatedAt: NOW - 10_000,
      quotas: [
        { provider: "openai", source: "codex", label: "5h", usedPct: 10, resetAt: NOW + HOUR, windowMinutes: 300 },
        { provider: "openai", source: "codex", label: "7d", usedPct: 100, resetAt: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    }], { nowMs: NOW });
    const g = weekly.groups[0]!;
    const bar5h = g.bars.find((b) => b.label === "5h")!;
    assert.equal(bar5h.remainPct, 90);
    assert.equal(bar5h.effectiveRemainPct, 0);
    assert.equal(bar5h.constrainedByLabel, "7d");
    assert.equal(bar5h.constrainedUntilAt, NOW + 3 * DAY);
    assert.equal(g.constrainedUntilAt, NOW + 3 * DAY);

    const view = sanitizeRegisteredAccountView({
      id: "slot-1", provider: "codex", accountKey: "a".repeat(16), label: "备用A",
      isActive: false, switchable: false, slotAvailable: false, resetElapsed: true,
      status: "cooldown", statusNote: "限流中", retryAfterUntilMs: NOW + 5 * MIN, lastSeenAt: NOW,
    });
    assert.equal(view.slotAvailable, false);
    assert.equal(view.resetElapsed, true);
    assert.equal(view.retryAfterUntilMs, NOW + 5 * MIN);
    assert.equal(view.primaryResetAt, undefined);
  });
});
