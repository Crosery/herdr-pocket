import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { HostQuotaProviderGroup, HostQuotasResult, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  clearAccountRegistryFeedback,
  probeHostAccountQuotas,
  resetAccountRegistryStoreForTest,
  switchHostAccount,
} from "../src/lib/accountRegistryStore.ts";
import {
  collectOrphanRegisteredProviderGroups,
  filterProviderAccountsForGroup,
  resolveLiveBarResetCountdown,
  resolveRegisteredAccountDisplayState,
  resolveStrictAccountHost,
  summarizePostSwitchProbeOutcome,
} from "../src/lib/quotaPresentationHelpers.ts";
import {
  SessionStreamCursorTracker,
  executeSessionStreamCatchup,
  shouldScheduleDesktopFastBindRetry,
} from "../src/lib/sessionSyncRouting.ts";

const BASE_MS = 1_800_000_000_000;

describe("Phase 2 Desktop: multi-host attribution, zero-CLI switch probe, 401/429 recovery & live countdowns", () => {
  test("strict host ownership prevents cross-machine mixing and forbids wrong-host switch fallback", () => {
    const hostA = { id: "host-a", name: "Mac Studio" };
    const hostB = { id: "host-b", name: "Linux Box" };
    const hostById = new Map([[hostA.id, hostA], [hostB.id, hostB]]);

    const acctA: RegisteredAccountView = {
      id: "a1", provider: "codex", accountKey: "k-a", label: "主号", maskedEmail: "al***@example.com",
      isActive: true, switchable: true, status: "ok", lastSeenAt: BASE_MS, hostId: "host-a", hostName: "Mac Studio",
    };
    const acctB: RegisteredAccountView = {
      id: "b1", provider: "codex", accountKey: "k-b", label: "备号", maskedEmail: "bo***@example.com",
      isActive: true, switchable: true, status: "ok", lastSeenAt: BASE_MS, hostId: "host-b", hostName: "Linux Box",
    };
    const offlineAcct: RegisteredAccountView = {
      ...acctB, id: "c1", hostId: "host-offline", hostName: "Offline Box",
    };

    assert.equal(resolveStrictAccountHost(acctA, hostById, [hostA, hostB])?.id, "host-a");
    assert.equal(resolveStrictAccountHost(offlineAcct, hostById, [hostA, hostB]), undefined, "offline hostId must NEVER silently fall back to hostA");

    const groupA: Pick<HostQuotaProviderGroup, "hostId" | "hostName" | "hostNames"> = {
      hostId: "host-a", hostName: "Mac Studio", hostNames: ["Mac Studio"],
    };
    const filteredA = filterProviderAccountsForGroup([acctA, acctB], groupA, "all");
    assert.deepEqual(filteredA.map((a) => a.id), ["a1"], "Host B account must never leak into Host A card");
  });

  test("orphan registered providers stay switchable when active account is 401 expired or 429 rate-limited with 0 live bars", () => {
    const expiredActive: RegisteredAccountView = {
      id: "cl-1", provider: "claude", accountKey: "cl-k1", label: "主号", isActive: true, switchable: true,
      status: "expired", statusNote: "401 登录过期", lastSeenAt: BASE_MS, hostId: "host-a", hostName: "Mac Studio",
    };
    const standbyHealthy: RegisteredAccountView = {
      id: "cl-2", provider: "claude", accountKey: "cl-k2", label: "备用号", isActive: false, switchable: true,
      status: "ok", primaryRemainPct: 92, lastSeenAt: BASE_MS, hostId: "host-a", hostName: "Mac Studio",
    };
    const orphans = collectOrphanRegisteredProviderGroups([expiredActive, standbyHealthy], [], "all");
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]?.provider, "claude");
    assert.equal(orphans[0]?.hostId, "host-a");
    assert.deepEqual(orphans[0]?.accounts.map((a) => a.id), ["cl-1", "cl-2"]);

    const dispExpired = resolveRegisteredAccountDisplayState(expiredActive, BASE_MS);
    assert.equal(dispExpired.badgeLabel, "已过期 (401)");
    assert.equal(dispExpired.needsRecovery, true);

    const rateLimited: RegisteredAccountView = {
      ...expiredActive, status: "cooldown", statusNote: "额度接口限流中（429）",
    };
    const disp429 = resolveRegisteredAccountDisplayState(rateLimited, BASE_MS);
    assert.equal(disp429.badgeLabel, "限流熔断 (429)");
    assert.equal(disp429.needsRecovery, true);
    assert.equal(disp429.recoveryLabel, "立即重试");
  });

  test("live reset countdown recalculates from resetAt and transitions cleanly past window expiry", () => {
    const resetAt = BASE_MS + 90 * 60_000;
    assert.match(resolveLiveBarResetCountdown({ resetAt, resetText: "frozen" }, BASE_MS), /1h\s*30m 后重置/);
    assert.equal(resolveLiveBarResetCountdown({ resetAt, resetText: "1m" }, resetAt + 65_000), "已重置 · 点击刷新");

    // Normal quota exhaustion (`status: "cooldown"` without 429 note) must NEVER display as HTTP 429!
    const exhaustedNormal: RegisteredAccountView = {
      id: "cx-exh",
      provider: "codex",
      accountKey: "k-exh",
      label: "普通耗尽号",
      hostId: "host-a",
      hostName: "Mac Studio",
      isActive: true,
      switchable: true,
      status: "cooldown",
      primaryRemainPct: 0,
      primaryResetAt: BASE_MS + 5 * 3_600_000,
      lastSeenAt: BASE_MS,
    };
    const dispNormal = resolveRegisteredAccountDisplayState(exhaustedNormal, BASE_MS);
    assert.equal(dispNormal.badgeLabel, "已用完");
    assert.equal(dispNormal.needsRecovery, false);
  });

  test("switchHostAccount and probeHostAccountQuotas await real live probe and surface exact remaining % or 401/429 error", async () => {
    resetAccountRegistryStoreForTest();
    const host = { id: "host-a", name: "Mac Studio" };

    const okOutcome = summarizePostSwitchProbeOutcome({
      hostName: host.name,
      accountLabel: "备用号",
      provider: "codex",
      quotasResult: {
        quotas: [{ provider: "openai", source: "codex", label: "5h", usedPct: 18, windowMinutes: 300 }],
        accounts: [{ id: "codex:bo", provider: "openai", source: "codex", status: "ok", quotaCount: 1 }],
        updatedAt: BASE_MS,
        sources: ["codex"],
      },
    });
    assert.equal(okOutcome.tone, "ok");
    assert.match(okOutcome.text, /82%/);

    const expiredOutcome = summarizePostSwitchProbeOutcome({
      hostName: host.name,
      accountLabel: "过期号",
      provider: "claude",
      quotasResult: {
        quotas: [],
        accounts: [{ id: "claude:old", provider: "claude", source: "claude", status: "expired", quotaCount: 0 }],
        updatedAt: BASE_MS,
        sources: ["claude"],
      },
    });
    assert.equal(expiredOutcome.tone, "error");
    assert.match(expiredOutcome.text, /401/);

    // Stale or wrong-account bar returned right after switch must NEVER claim target account has that %.
    const staleOldAccountOutcome = summarizePostSwitchProbeOutcome({
      hostName: host.name,
      accountLabel: "账号B",
      provider: "codex",
      quotasResult: {
        quotas: [{ provider: "openai", source: "codex", account: "账号A", label: "5h", usedPct: 20, windowMinutes: 300, stale: true }],
        accounts: [],
        updatedAt: BASE_MS,
        sources: ["codex"],
      },
    });
    assert.equal(staleOldAccountOutcome.tone, "error");
    assert.doesNotMatch(staleOldAccountOutcome.text, /80%/);

    // Exercise live switchHostAccount awaiting fetchHostQuotasImpl cleanly.
    let quotaProbed = false;
    const sw = await switchHostAccount(host, "codex", "b1", {
      rpcCallImpl: (async () => ({
        ok: true,
        provider: "codex",
        activeAccountId: "b1",
        rolledBack: false,
        accounts: [
          {
            id: "b1", provider: "codex", accountKey: "k-b", label: "备用号", isActive: true,
            switchable: true, status: "ok", lastSeenAt: BASE_MS,
          },
        ],
      })) as unknown as typeof import("../src/lib/relay.ts").rpcCall,
      fetchHostQuotasImpl: (async (): Promise<HostQuotasResult> => {
        quotaProbed = true;
        return {
          quotas: [{ provider: "openai", source: "codex", label: "5h", usedPct: 12, windowMinutes: 300 }],
          accounts: [{ id: "codex:b", provider: "openai", source: "codex", status: "ok", quotaCount: 1 }],
          updatedAt: BASE_MS,
          sources: ["codex"],
        };
      }) as unknown as typeof import("../src/lib/hostQuotasStore.ts").fetchHostQuotas,
    });
    assert.equal(sw?.ok, true);
    assert.equal(quotaProbed, true, "switchHostAccount must await live quota probe before finalizing");

    let recoverProbed = false;
    await probeHostAccountQuotas(host, "claude", "主号", {
      rpcCallImpl: (async () => ({})) as unknown as typeof import("../src/lib/relay.ts").rpcCall,
      fetchHostQuotasImpl: (async () => {
        recoverProbed = true;
        return null;
      }) as unknown as typeof import("../src/lib/hostQuotasStore.ts").fetchHostQuotas,
    });
    assert.equal(recoverProbed, true);
    clearAccountRegistryFeedback();
    resetAccountRegistryStoreForTest();
  });

  test("Desktop sessionSyncRouting fences late old-session catch-up RPC after rotation and gates live bind retry", async () => {
    const cursors = new SessionStreamCursorTracker(() => BASE_MS);
    cursors.setSession("s1", "codex:rootA");
    cursors.observe("s1", { kind: "session", event: { id: "a1", pos: "1", ts: BASE_MS, session: "codex:rootA" } });

    let resolveLateRpc!: (page: { sessionKey: string; events: Array<{ id: string; pos: string; ts: number; session: string }>; more: boolean; nextBefore: null }) => void;
    const latePromise = new Promise<{ sessionKey: string; events: Array<{ id: string; pos: string; ts: number; session: string }>; more: boolean; nextBefore: null }>((r) => {
      resolveLateRpc = r;
    });
    const delivered: unknown[] = [];
    const job = executeSessionStreamCatchup({
      subId: () => "s1",
      isStillActive: () => true,
      fetchPage: () => latePromise,
      cursors,
      onEvent: (ev) => delivered.push(ev),
    });

    // Stream rotates to rootB BEFORE the old catch-up RPC returns!
    cursors.observe("s1", { kind: "session_replace", sessionKey: "codex:rootB", events: [{ id: "b1", pos: "1", ts: BASE_MS + 10, session: "codex:rootB" }] });
    resolveLateRpc({ sessionKey: "codex:rootA", events: [{ id: "a1", pos: "1", ts: BASE_MS, session: "codex:rootA" }], more: false, nextBefore: null });
    await job;

    assert.deepEqual(delivered, [], "late catch-up RPC for superseded session A must never overwrite session B");
    assert.equal(cursors.get("s1")?.sessionKey, "codex:rootB");
    assert.equal(cursors.isLateCrossSessionEvent("s1", { kind: "session", event: { id: "b2", session: "codex:rootB" } }), false);

    assert.equal(shouldScheduleDesktopFastBindRetry({ isShell: false, exitedToShell: false, dormant: false }, 0), true);
    assert.equal(shouldScheduleDesktopFastBindRetry({ isShell: false, exitedToShell: false, dormant: false }, 4), false);
    assert.equal(shouldScheduleDesktopFastBindRetry({ isShell: true }, 0), false);
  });
});
