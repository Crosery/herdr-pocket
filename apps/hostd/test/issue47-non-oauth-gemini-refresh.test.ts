import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSwarmHiveOverview,
  selectContextualStatusQuota,
  type AggregatedSubscriptionAccount,
  type HostQuotaProviderGroup,
  type SubSession,
} from "@herdr-pocket/protocol";
import { detectGeminiCliOAuth } from "../src/usage.ts";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "hp-issue47-"));
}

function writeGeminiCreds(homeDir: string, payload: Record<string, unknown>): void {
  const dir = join(homeDir, ".gemini");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "oauth_creds.json"), JSON.stringify(payload), "utf8");
}

function makeLiveGroup(id: string, providerKey: string, label: string, remainPct = 78): HostQuotaProviderGroup {
  return {
    id,
    providerKey,
    brandProvider: providerKey,
    shortLabel: label,
    title: label,
    primaryWindow: { label: "5h", remainPct, tone: "ok" },
    minRemainPct: remainPct,
    tone: "ok",
    alertSeverity: null,
    hostCount: 1,
    totalHostCount: 1,
    hosts: [{ hostId: "host-1", hostName: "MacBook", minRemainPct: remainPct, tone: "ok", windows: [{ key: "5h", label: "5h", remainPct, tone: "ok" }] }],
    windows: [{ key: "5h", label: "5h", remainPct, tone: "ok" }],
  } as unknown as HostQuotaProviderGroup;
}

function makeAccount(
  id: string,
  source: string,
  brandProvider: string,
  status: AggregatedSubscriptionAccount["status"],
): AggregatedSubscriptionAccount {
  return {
    id,
    source,
    provider: brandProvider,
    providerKey: brandProvider,
    brandProvider,
    providerTitle: id,
    status,
    hostIds: ["host-1"],
    hostNames: ["MacBook"],
    hasLiveWindows: false,
  } as unknown as AggregatedSubscriptionAccount;
}

describe("Issue #47: Gemini OAuth refresh_token & non-OAuth API-key quota isolation", () => {
  test("detectGeminiCliOAuth does NOT flag expired when refresh_token is present (auto-refreshable)", () => {
    const home = makeTempHome();
    try {
      const now = 1_770_000_000_000;
      writeGeminiCreds(home, {
        access_token: "ya29.stale-short-lived-access",
        refresh_token: "1//0g-valid-refresh-token",
        expiry_date: now - 3_600_000,
      });
      const det = detectGeminiCliOAuth(home, now);
      assert.equal(det.isOAuth, true);
      assert.equal(det.expired, false, "short-lived access token with refresh_token must NOT report expired");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("detectGeminiCliOAuth still flags expired when expiry_date is past AND refresh_token is absent", () => {
    const home = makeTempHome();
    try {
      const now = 1_770_000_000_000;
      writeGeminiCreds(home, {
        access_token: "ya29.truly-expired-no-refresh",
        expiry_date: now - 60_000,
      });
      const det = detectGeminiCliOAuth(home, now);
      assert.equal(det.isOAuth, true);
      assert.equal(det.expired, true, "expired token without refresh_token must still report expired");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("selectContextualStatusQuota blocks omp+gemini-4-hydrogen from cross-matching expired gemini:cli account", () => {
    const expiredGeminiCli = makeAccount("gemini:cli", "gemini", "gemini", "expired");
    const liveClaude = makeLiveGroup("claude", "claude", "Claude", 82);

    const sel = selectContextualStatusQuota({
      groups: [liveClaude],
      accounts: [expiredGeminiCli],
      focusedAgent: {
        key: "host-1/hc:omp1",
        harness: "omp",
        model: "gemini-4-hydrogen",
        deviceId: "host-1",
        isShell: false,
      },
    });
    assert.equal(sel.matchedWindow, false, "omp running gemini model must NOT cross-match gemini:cli account");
    assert.notEqual(sel.primaryAccount?.id, "gemini:cli");
  });

  test("selectContextualStatusQuota suppresses OAuth window match when focusedAgent.authMode === 'api_key'", () => {
    const liveClaude = makeLiveGroup("claude", "claude", "Claude", 91);
    const liveCodex = makeLiveGroup("codex", "codex", "Codex", 85);

    const sel = selectContextualStatusQuota({
      groups: [liveClaude, liveCodex],
      accounts: [],
      focusedAgent: {
        key: "host-1/hc:api1",
        harness: "claude",
        model: "claude-opus-4-6",
        deviceId: "host-1",
        isShell: false,
        authMode: "api_key",
        costUsd: 1.42,
      },
    });
    assert.equal(sel.matchedWindow, false, "API-key session must NOT falsely claim OAuth subscription match");
  });

  test("selectContextualStatusQuota preserves OAuth match when focusedAgent.authMode === 'oauth'", () => {
    const liveClaude = makeLiveGroup("claude", "claude", "Claude", 91);
    const sel = selectContextualStatusQuota({
      groups: [liveClaude],
      accounts: [],
      focusedAgent: {
        key: "host-1/hc:oauth1",
        harness: "claude",
        model: "claude-opus-4-6",
        deviceId: "host-1",
        isShell: false,
        authMode: "oauth",
      },
    });
    assert.equal(sel.matchedWindow, true);
    assert.equal(sel.primaryGroup?.id, "claude");
  });

  test("PBT (200 trials): authMode='api_key' never matches OAuth window; refresh_token never reports expired", () => {
    const harnesses = ["claude", "codex", "gemini", "omp", "pi", "antigravity", "dsh"] as const;
    const models = ["claude-sonnet-4-6", "gpt-5.4", "gemini-4-hydrogen", "deepseek-r1"] as const;
    const groups = [
      makeLiveGroup("claude", "claude", "Claude", 72),
      makeLiveGroup("codex", "codex", "Codex", 65),
      makeLiveGroup("antigravity", "antigravity", "AGY", 88),
    ];
    const accounts = [
      makeAccount("gemini:cli", "gemini", "gemini", "expired"),
      makeAccount("omp:google-ai-ultra", "omp", "gemini", "ok"),
    ];
    const home = makeTempHome();
    try {
      for (let i = 0; i < 200; i += 1) {
        const harness = harnesses[i % harnesses.length]!;
        const model = models[(i * 3) % models.length]!;
        const sel = selectContextualStatusQuota({
          groups,
          accounts,
          focusedAgent: {
            key: `host-1/hc:pbt-${i}`,
            harness,
            model,
            deviceId: "host-1",
            isShell: false,
            authMode: "api_key",
          },
        });
        assert.equal(sel.matchedWindow, false, `trial ${i}: api_key ${harness}/${model} must never match OAuth`);

        const now = 1_780_000_000_000 + i * 10_000;
        const hasRefresh = i % 2 === 0;
        const delta = ((i % 7) - 3) * 1_800_000;
        writeGeminiCreds(home, {
          access_token: `tok-${i}`,
          ...(hasRefresh ? { refresh_token: `ref-${i}` } : {}),
          expiry_date: now + delta,
        });
        const det = detectGeminiCliOAuth(home, now);
        if (hasRefresh) {
          assert.equal(det.expired, false, `trial ${i}: refresh_token must keep expired=false`);
        } else {
          assert.equal(det.expired, delta <= 0, `trial ${i}: no refresh_token must reflect expiry_date`);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Antigravity Swarm Hive detection: excludes plain self subagents", () => {
  test("Antigravity session with only plain 'self' subagents is NOT misclassified as Swarm Hive", () => {
    const selfSubs: SubSession[] = [
      { key: "agy:s1", parent: "agy:root", harness: "antigravity", role: "self", title: "self", status: "working", updatedAt: 1, children: 0 },
      { key: "agy:s2", parent: "agy:root", harness: "antigravity", role: "self", title: "self", status: "idle", updatedAt: 1, children: 0 },
    ];
    const overview = buildSwarmHiveOverview("antigravity", selfSubs, selfSubs.length);
    assert.equal(overview.isSwarmHive, false, "plain self subagents must NOT trigger Swarm Hive mode");
    assert.equal(overview.workers[0]?.roleLabel, "子会话");
    assert.notEqual(overview.workers[0]?.roleLabel, "工蜂");
  });

  test("Antigravity session with named roster workers activates Swarm Hive with exact roles", () => {
    const swarmSubs: SubSession[] = [
      { key: "agy:w1", parent: "agy:root", harness: "antigravity", role: "builder-breaker", title: "Core fix", status: "working", updatedAt: 1, children: 0 },
      { key: "agy:w2", parent: "agy:root", harness: "antigravity", role: "watchdog-whip", title: "Discipline patrol", status: "waiting", updatedAt: 1, children: 0 },
      { key: "agy:w3", parent: "agy:root", harness: "antigravity", role: "architect-ui", title: "Design spec", status: "done", updatedAt: 1, children: 0 },
    ];
    const overview = buildSwarmHiveOverview("antigravity", swarmSubs, swarmSubs.length);
    assert.equal(overview.isSwarmHive, true);
    assert.equal(overview.workingCount, 1);
    assert.equal(overview.workers[0]?.roleLabel, "工蜂");
    assert.equal(overview.workers[1]?.roleLabel, "巡检");
    assert.equal(overview.workers[2]?.roleLabel, "架构");
  });
});
