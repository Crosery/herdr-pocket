/**
 * Regression & Real Headless Chromium E2E Acceptance Suite for v0.3.46-beta.34:
 * Shared Account Pool Sync + Owner-Only E2EE Email Reveal + Privacy Mask Toggle
 * + 1-Click Canonical Dedup + Truthful Account Switch Receipts.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  computeCanonicalEmailHash,
  generateAccountSyncKeypair,
  openAccountSyncBundle,
  sealAccountRevealLabels,
  sealAccountSyncBundle,
  type AccountE2eeWireEnvelope,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  computeSyncedHostNames,
  countDuplicateAccountSlots,
  findCrossHostStandbyCandidate,
  getPrivacyMaskEnabled,
  getRevealedAccountEmail,
  resetAccountPoolSyncStateForTest,
  resolveAccountDisplayIdentity,
  revealOwnerAccountEmails,
  setPrivacyMaskEnabled,
  syncProviderPoolAcrossHosts,
  syncSingleAccountAndSwitch,
} from "../src/lib/accountPoolSyncClient.ts";
import {
  buildSwitchActionReceipt,
  formatSwitchAndRecoverFeedback,
  type AccountsSwitchAndRecoverResult,
} from "../src/lib/accountRecoveryClient.ts";
import { resetAccountRegistryStoreForTest } from "../src/lib/accountRegistryStore.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const NOW_MS = Date.UTC(2027, 0, 2, 15, 0, 0);
const HOUR_MS = 3_600_000;

function makeAcct(overrides: Partial<RegisteredAccountView> & { id: string }): RegisteredAccountView {
  return {
    provider: "codex",
    accountKey: `key:${overrides.id}`,
    label: `al***@example.com`,
    maskedEmail: `al***@example.com`,
    isActive: false,
    switchable: true,
    status: "ok",
    lastSeenAt: NOW_MS - 10_000,
    hostId: "host-home",
    hostName: "家里的 Mac",
    ...overrides,
  };
}

describe("b34 Unit: Owner E2EE Email Reveal, Privacy Mask, Dedup, E2EE Pool Sync & Truthful Switch", () => {
  test("revealOwnerAccountEmails decrypts sealed labels strictly in memory and respects privacyMask toggle", async () => {
    resetAccountPoolSyncStateForTest();
    const host = { id: "host-home", name: "家里的 Mac" };
    const calls: string[] = [];

    const mockRpc = async (hostId: string, method: string, params: unknown) => {
      calls.push(`${hostId}:${method}`);
      if (method === "accounts.revealLabels") {
        const p = params as { sessionId: string; viewerPublicKeyB64: string };
        const sealed = sealAccountRevealLabels({
          hostId,
          sessionId: p.sessionId,
          viewerPublicKeyB64: p.viewerPublicKeyB64,
          payload: {
            v: 1,
            hostId,
            revealedAt: NOW_MS,
            emailsByAccountId: { "c-1": "alice.dev@example.com", "c-2": "alice.ops@example.com" },
          },
        });
        return { ok: true, hostId, sessionId: p.sessionId, sealed, revealedCount: 2 };
      }
      return {};
    };

    const count = await revealOwnerAccountEmails([host], { rpcCallImpl: mockRpc });
    assert.equal(count, 2);
    assert.equal(getRevealedAccountEmail("host-home", "c-1"), "alice.dev@example.com");
    assert.equal(getPrivacyMaskEnabled(), false);

    const revealedMap = new Map<string, string>([["host-home:c-1", "alice.dev@example.com"]]);
    const acct = makeAcct({
      id: "c-1",
      label: "al***@example.com",
      maskedEmail: "al***@example.com",
      identityHint: "尾号 7k · #8580",
    });

    const clearIdentity = resolveAccountDisplayIdentity(acct, revealedMap, false);
    assert.equal(clearIdentity.primaryText, "alice.dev@example.com");
    assert.equal(clearIdentity.isRevealed, true);
    assert.equal(clearIdentity.identityHint, undefined);

    setPrivacyMaskEnabled(true);
    const maskedIdentity = resolveAccountDisplayIdentity(acct, revealedMap, true);
    assert.equal(maskedIdentity.primaryText, "al***@example.com");
    assert.equal(maskedIdentity.identityHint, "尾号 7k · #8580");
    assert.equal(maskedIdentity.isRevealed, false);

    // Custom non-email alias keeps alias primary and shows decrypted email secondary in clear mode
    const customAlias = makeAcct({
      id: "c-1",
      label: "主力 Max",
      maskedEmail: "al***@example.com",
    });
    const aliasClear = resolveAccountDisplayIdentity(customAlias, revealedMap, false);
    assert.equal(aliasClear.primaryText, "主力 Max");
    assert.equal(aliasClear.secondaryEmail, "alice.dev@example.com");
    assert.equal(aliasClear.isRevealed, true);

    // Unsupported hostd `{}` returns 0 silently without throwing
    const unsupportedCount = await revealOwnerAccountEmails([{ id: "host-old", name: "Old Mac" }], {
      rpcCallImpl: async () => ({}),
    });
    assert.equal(unsupportedCount, 0);
    assert.ok(calls.includes("host-home:accounts.revealLabels"));
    resetAccountPoolSyncStateForTest();
  });

  test("countDuplicateAccountSlots, computeSyncedHostNames, and findCrossHostStandbyCandidate behave deterministically", () => {
    const hashAlice = computeCanonicalEmailHash("codex", "alice.dev@example.com");
    const hashBob = computeCanonicalEmailHash("codex", "bob.backup@example.com");
    const all: RegisteredAccountView[] = [
      makeAcct({ id: "h-a1", hostId: "host-home", hostName: "家里的 Mac", isActive: true, primaryRemainPct: 0, canonicalEmailHash: hashAlice, duplicateGroupId: "dup-1", duplicateCount: 2 }),
      makeAcct({ id: "h-a2", hostId: "host-home", hostName: "家里的 Mac", isActive: false, primaryRemainPct: 0, canonicalEmailHash: hashAlice, duplicateGroupId: "dup-1", duplicateCount: 2 }),
      makeAcct({ id: "m-a1", hostId: "host-mbp", hostName: "MacBook", isActive: false, primaryRemainPct: 0, canonicalEmailHash: hashAlice }),
      makeAcct({ id: "m-b1", hostId: "host-mbp", hostName: "MacBook", isActive: false, primaryRemainPct: 92, canonicalEmailHash: hashBob }),
    ];
    const dup = countDuplicateAccountSlots(all);
    assert.equal(dup.duplicateSlotCount, 1);
    assert.equal(dup.duplicateGroupCount, 1);
    assert.deepEqual(dup.hostIdsWithDuplicates, ["host-home"]);

    const hostMap = new Map([
      ["host-home", { id: "host-home", name: "家里的 Mac" }],
      ["host-mbp", { id: "host-mbp", name: "MacBook" }],
    ]);
    const syncedAlice = computeSyncedHostNames(all[0]!, all, hostMap);
    assert.equal(syncedAlice.count, 2);
    assert.deepEqual(syncedAlice.hostNames, ["家里的 Mac", "MacBook"]);

    const cross = findCrossHostStandbyCandidate("codex", "host-home", all, NOW_MS);
    assert.ok(cross);
    assert.equal(cross.account.id, "m-b1");
    assert.equal(cross.sourceHostId, "host-mbp");
    assert.equal(cross.remainPct, 92);
  });

  test("syncProviderPoolAcrossHosts & syncSingleAccountAndSwitch execute strict 3-step E2EE handshake + switchAndRecover", async () => {
    resetAccountRegistryStoreForTest();
    resetAccountPoolSyncStateForTest();
    const hostA = { id: "host-home", name: "家里的 Mac" };
    const hostB = { id: "host-mbp", name: "MacBook" };
    const hashBob = computeCanonicalEmailHash("codex", "bob.backup@example.com");
    const receiveSessions = new Map<string, { kp: ReturnType<typeof generateAccountSyncKeypair>; sourceHostId: string; targetHostId: string }>();
    const trace: Array<{ hostId: string; method: string; scope?: string }> = [];

    const mockRpc = async (hostId: string, method: string, params: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>;
      trace.push({ hostId, method, ...(typeof p.scope === "string" ? { scope: p.scope } : {}) });
      if (method === "accounts.sync.beginReceive") {
        const kp = generateAccountSyncKeypair();
        const sessionId = `sync-${receiveSessions.size + 1}`;
        receiveSessions.set(sessionId, { kp, sourceHostId: String(p.sourceHostId), targetHostId: hostId });
        return { ok: true, sessionId, targetHostId: hostId, recipientPublicKeyB64: kp.publicKeyB64, expiresAt: NOW_MS + 60_000 };
      }
      if (method === "accounts.sync.exportSealed") {
        const sealed = sealAccountSyncBundle({
          sourceHostId: hostId,
          targetHostId: String(p.targetHostId),
          sessionId: String(p.sessionId),
          recipientPublicKeyB64: String(p.recipientPublicKeyB64),
          bundle: {
            v: 1,
            exportedAt: NOW_MS,
            sourceHostId: hostId,
            items: [{ provider: "codex", accountKey: "key:m-b1", canonicalEmailHash: hashBob, maskedEmail: "bo***@example.com", capturedAt: NOW_MS, snapshot: { opaque: "enc" } }],
          },
        });
        return { ok: true, sourceHostId: hostId, targetHostId: String(p.targetHostId), sessionId: String(p.sessionId), itemCount: 1, sealed };
      }
      if (method === "accounts.sync.importSealed") {
        const sess = receiveSessions.get(String(p.sessionId));
        assert.ok(sess, "importSealed must match an active receive session");
        const opened = openAccountSyncBundle({
          sourceHostId: String(p.sourceHostId),
          targetHostId: hostId,
          sessionId: String(p.sessionId),
          recipientPrivateKey: sess.kp.privateKey,
          sealed: p.sealed as AccountE2eeWireEnvelope,
        });
        assert.equal(opened.items.length, 1);
        return {
          ok: true,
          imported: 1,
          updated: 0,
          skipped: 0,
          accounts: [makeAcct({ id: "home-imported-b1", hostId, hostName: "家里的 Mac", canonicalEmailHash: hashBob, primaryRemainPct: 92 })],
        };
      }
      if (method === "accounts.switchAndRecover") {
        return {
          ok: true,
          provider: "codex",
          activeAccountId: String(p.accountId),
          activeAccountLabel: "bo***@example.com",
          activeRemainPct: 92,
          switched: true,
          rolledBack: false,
          verifiedLiveIdentity: true,
          restartedAgentKeys: ["host-home/hc:t1"],
          stillOnOldAccountKeys: ["host-home/hc:t2"],
          summaryText: "",
        } satisfies AccountsSwitchAndRecoverResult;
      }
      return {};
    };

    const syncRes = await syncProviderPoolAcrossHosts([hostA, hostB], {
      provider: "codex",
      accounts: [makeAcct({ id: "m-b1", hostId: "host-mbp", canonicalEmailHash: hashBob, switchable: true })],
      rpcCallImpl: mockRpc,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.imported, 1);
    assert.deepEqual(
      trace.slice(0, 3).map((t) => `${t.hostId}:${t.method}`),
      [
        "host-home:accounts.sync.beginReceive",
        "host-mbp:accounts.sync.exportSealed",
        "host-home:accounts.sync.importSealed",
      ],
    );

    const swRes = await syncSingleAccountAndSwitch(
      hostB,
      hostA,
      makeAcct({ id: "m-b1", hostId: "host-mbp", canonicalEmailHash: hashBob }),
      undefined,
      { rpcCallImpl: mockRpc },
    );
    assert.equal(swRes.ok, true);
    assert.equal(swRes.activeAccountId, "home-imported-b1");
    assert.equal(trace[trace.length - 1]?.method, "accounts.switchAndRecover");
    assert.equal(trace[trace.length - 1]?.scope, "stuck_and_idle");

    const receipt = buildSwitchActionReceipt(hostA, "codex", swRes);
    assert.ok(receipt);
    assert.equal(receipt.restartedCount, 1);
    assert.deepEqual(receipt.stillOnOldAccountKeys, ["host-home/hc:t2"]);
  });

  test("formatSwitchAndRecoverFeedback reports keychain ACL failures and live-identity verification failures honestly", () => {
    const aclFb = formatSwitchAndRecoverFeedback({
      ok: false,
      provider: "claude",
      switched: false,
      rolledBack: true,
      keychainAclBlocked: true,
      summaryText: "",
    });
    assert.equal(aclFb.tone, "error");
    assert.match(aclFb.text, /钥匙串/);

    const verifyFailFb = formatSwitchAndRecoverFeedback({
      ok: true,
      provider: "codex",
      switched: true,
      rolledBack: false,
      verifiedLiveIdentity: false,
      summaryText: "",
    });
    assert.equal(verifyFailFb.tone, "error");
    assert.match(verifyFailFb.text, /实态校验/);
  });
});

// ---------------------------------------------------------------------------
// Real Headless Chromium E2E Acceptance Suite
// ---------------------------------------------------------------------------

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>b34 Shared Pool & Truthful Switch E2E</title>
  <style>
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--bg); color: var(--ink); font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif); }
    .e2e-shell { max-width: 1120px; margin: 0 auto; padding: 18px 20px 36px; box-sizing: border-box; container-type: inline-size; container-name: sfpage; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/@b34-pool-entry.tsx"></script>
</body>
</html>`;

const RELAY_STUB = `
export * from "/src/lib/relay.ts?real";
import {
  computeCanonicalEmailHash,
  generateAccountSyncKeypair,
  openAccountSyncBundle,
  sealAccountRevealLabels,
  sealAccountSyncBundle,
} from "@herdr-pocket/protocol";

const NOW = Date.UTC(2027, 0, 2, 15, 0, 0);
const HOUR = 3_600_000;
const calls = (window.__B34_POOL_CALLS__ = window.__B34_POOL_CALLS__ || []);

const hashAlice = computeCanonicalEmailHash("codex", "alice.dev@example.com");
const hashBob = computeCanonicalEmailHash("codex", "bob.backup@example.com");
const hashClaude = computeCanonicalEmailHash("claude", "carol.work@example.com");
const hashClaudeAcl = computeCanonicalEmailHash("claude", "dave.acl@example.com");

const state = {
  deduped: false,
  syncedPool: false,
  homeActiveCodexId: "codex-home-exhausted",
  receiveSessions: new Map(),
};

const rawEmailsByHost = {
  "host-home": {
    "codex-home-exhausted": "alice.dev@example.com",
    "codex-home-dup": "alice.dev@example.com",
    "codex-home-bob-synced": "bob.backup@example.com",
    "claude-home-1": "carol.work@example.com",
    "claude-home-acl": "dave.acl@example.com",
  },
  "host-mbp": {
    "codex-mbp-bob": "bob.backup@example.com",
    "codex-mbp-alice-synced": "alice.dev@example.com",
  },
};

function buildAccounts(hostId) {
  if (hostId === "host-home") {
    const out = [
      {
        id: "codex-home-exhausted",
        provider: "codex",
        accountKey: "key:alice",
        canonicalEmailHash: hashAlice,
        identityHint: "尾号 7k · #8580",
        label: "al***@example.com",
        maskedEmail: "al***@example.com",
        plan: "Plus",
        isActive: state.homeActiveCodexId === "codex-home-exhausted",
        switchable: true,
        slotAvailable: true,
        status: "cooldown",
        primaryRemainPct: 0,
        primaryResetAt: NOW + 2 * HOUR,
        lastSeenAt: NOW - 10_000,
        lastProbedAt: NOW - 5_000,
        hostId: "host-home",
        hostName: "家里的 Mac",
        ...(!state.deduped ? { duplicateGroupId: "dup-alice", duplicateCount: 2 } : {}),
        ...(state.syncedPool ? { syncedHostIds: ["host-home", "host-mbp"] } : {}),
      },
      ...(!state.deduped
        ? [{
            id: "codex-home-dup",
            provider: "codex",
            accountKey: "key:alice-legacy",
            canonicalEmailHash: hashAlice,
            identityHint: "尾号 7k · #8580",
            label: "al***@example.com",
            maskedEmail: "al***@example.com",
            plan: "Plus",
            isActive: false,
            switchable: true,
            slotAvailable: true,
            status: "cooldown",
            primaryRemainPct: 0,
            primaryResetAt: NOW + 2 * HOUR,
            lastSeenAt: NOW - 40_000,
            lastProbedAt: NOW - 35_000,
            hostId: "host-home",
            hostName: "家里的 Mac",
            duplicateGroupId: "dup-alice",
            duplicateCount: 2,
          }]
        : []),
      ...(state.syncedPool
        ? [{
            id: "codex-home-bob-synced",
            provider: "codex",
            accountKey: "key:bob",
            canonicalEmailHash: hashBob,
            identityHint: "尾号 3m · #4201",
            label: "bo***@example.com",
            maskedEmail: "bo***@example.com",
            plan: "Pro",
            isActive: state.homeActiveCodexId === "codex-home-bob-synced",
            switchable: true,
            slotAvailable: true,
            status: "ok",
            primaryRemainPct: 92,
            primaryResetAt: NOW + 5 * HOUR,
            lastSeenAt: NOW - 2_000,
            lastProbedAt: NOW - 2_000,
            hostId: "host-home",
            hostName: "家里的 Mac",
            syncedHostIds: ["host-home", "host-mbp"],
          }]
        : []),
      {
        id: "claude-home-1",
        provider: "claude",
        accountKey: "key:carol",
        canonicalEmailHash: hashClaude,
        identityHint: "尾号 9p · #1102",
        label: "ca***@example.com",
        maskedEmail: "ca***@example.com",
        plan: "Max",
        isActive: true,
        switchable: true,
        slotAvailable: true,
        status: "ok",
        primaryRemainPct: 76,
        primaryResetAt: NOW + 4 * HOUR,
        lastSeenAt: NOW - 8_000,
        lastProbedAt: NOW - 6_000,
        hostId: "host-home",
        hostName: "家里的 Mac",
      },
      {
        id: "claude-home-acl",
        provider: "claude",
        accountKey: "key:dave",
        canonicalEmailHash: hashClaudeAcl,
        identityHint: "尾号 2r · #6604",
        label: "da***@example.com",
        maskedEmail: "da***@example.com",
        plan: "Pro",
        isActive: false,
        switchable: true,
        slotAvailable: true,
        status: "ok",
        primaryRemainPct: 88,
        primaryResetAt: NOW + 4 * HOUR,
        lastSeenAt: NOW - 8_000,
        lastProbedAt: NOW - 6_000,
        hostId: "host-home",
        hostName: "家里的 Mac",
      },
    ];
    return out;
  }
  if (hostId === "host-mbp") {
    return [
      {
        id: "codex-mbp-bob",
        provider: "codex",
        accountKey: "key:bob",
        canonicalEmailHash: hashBob,
        identityHint: "尾号 3m · #4201",
        label: "bo***@example.com",
        maskedEmail: "bo***@example.com",
        plan: "Pro",
        isActive: true,
        switchable: true,
        slotAvailable: true,
        status: "ok",
        primaryRemainPct: 92,
        primaryResetAt: NOW + 5 * HOUR,
        lastSeenAt: NOW - 6_000,
        lastProbedAt: NOW - 5_000,
        hostId: "host-mbp",
        hostName: "MacBook",
        ...(state.syncedPool ? { syncedHostIds: ["host-home", "host-mbp"] } : {}),
      },
    ];
  }
  return [];
}

export async function rpcCall(hostId, method, params) {
  calls.push({ hostId, method, params });
  if (method === "host.quotas") {
    if (hostId === "host-home") {
      const codexUsed = state.homeActiveCodexId === "codex-home-bob-synced" ? 8 : 100;
      const codexEmail = state.homeActiveCodexId === "codex-home-bob-synced" ? "bo***@example.com" : "al***@example.com";
      return {
        updatedAt: NOW,
        hostId,
        hostName: "家里的 Mac",
        quotas: [
          { provider: "OpenAI Codex", source: "codex", label: "5h 会话窗口", usedPct: codexUsed, windowMinutes: 300, resetAt: NOW + 2 * HOUR, account: codexEmail, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "Claude", source: "claude", label: "5h 会话窗口", usedPct: 24, windowMinutes: 300, resetAt: NOW + 4 * HOUR, account: "ca***@example.com", focusTier: "primary", hostId, hostName: "家里的 Mac" },
        ],
        accounts: [
          { id: "q-codex-home", provider: "codex", source: "codex", account: codexEmail, plan: "Plus", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
          { id: "q-claude-home", provider: "claude", source: "claude", account: "ca***@example.com", plan: "Max", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
        ],
      };
    }
    return {
      updatedAt: NOW,
      hostId,
      hostName: "MacBook",
      quotas: [
        { provider: "OpenAI Codex", source: "codex", label: "5h 会话窗口", usedPct: 8, windowMinutes: 300, resetAt: NOW + 5 * HOUR, account: "bo***@example.com", focusTier: "primary", hostId, hostName: "MacBook" },
      ],
      accounts: [
        { id: "q-codex-mbp", provider: "codex", source: "codex", account: "bo***@example.com", plan: "Pro", status: "ok", quotaCount: 1, hostId, hostName: "MacBook" },
      ],
    };
  }
  if (method === "accounts.list") {
    const list = buildAccounts(hostId);
    return { accounts: params?.provider ? list.filter((a) => a.provider === params.provider) : list, updatedAt: Date.now(), hostId, hostName: hostId === "host-home" ? "家里的 Mac" : "MacBook" };
  }
  if (method === "accounts.revealLabels") {
    const emailsByAccountId = rawEmailsByHost[hostId] || {};
    const sealed = sealAccountRevealLabels({
      hostId,
      sessionId: params.sessionId,
      viewerPublicKeyB64: params.viewerPublicKeyB64,
      payload: { v: 1, hostId, revealedAt: NOW, emailsByAccountId },
    });
    return { ok: true, hostId, sessionId: params.sessionId, sealed, revealedCount: Object.keys(emailsByAccountId).length };
  }
  if (method === "accounts.dedup") {
    state.deduped = true;
    return {
      ok: true,
      mergedCount: 1,
      mergedGroups: [{ provider: "codex", canonicalEmailHash: hashAlice, keptAccountId: "codex-home-exhausted", removedAccountIds: ["codex-home-dup"] }],
      accounts: buildAccounts(hostId),
    };
  }
  if (method === "accounts.sync.beginReceive") {
    const kp = generateAccountSyncKeypair();
    const sessionId = "sess-" + (state.receiveSessions.size + 1);
    state.receiveSessions.set(sessionId, { kp, sourceHostId: params.sourceHostId, targetHostId: hostId });
    return { ok: true, sessionId, targetHostId: hostId, recipientPublicKeyB64: kp.publicKeyB64, expiresAt: NOW + 60_000 };
  }
  if (method === "accounts.sync.exportSealed") {
    const sealed = sealAccountSyncBundle({
      sourceHostId: hostId,
      targetHostId: params.targetHostId,
      sessionId: params.sessionId,
      recipientPublicKeyB64: params.recipientPublicKeyB64,
      bundle: {
        v: 1,
        exportedAt: NOW,
        sourceHostId: hostId,
        items: [{ provider: params?.provider || "codex", accountKey: "key:bob", canonicalEmailHash: hashBob, maskedEmail: "bo***@example.com", capturedAt: NOW, snapshot: { enc: 1 } }],
      },
    });
    return { ok: true, sourceHostId: hostId, targetHostId: params.targetHostId, sessionId: params.sessionId, itemCount: 1, sealed };
  }
  if (method === "accounts.sync.importSealed") {
    const sess = state.receiveSessions.get(params.sessionId);
    if (!sess) return { ok: false, imported: 0, updated: 0, skipped: 0, accounts: [], error: "session expired" };
    openAccountSyncBundle({
      sourceHostId: params.sourceHostId,
      targetHostId: hostId,
      sessionId: params.sessionId,
      recipientPrivateKey: sess.kp.privateKey,
      sealed: params.sealed,
    });
    state.syncedPool = true;
    return { ok: true, imported: 1, updated: 0, skipped: 0, accounts: buildAccounts(hostId) };
  }
  if (method === "accounts.switchAndRecover") {
    if (params?.accountId === "claude-home-acl") {
      return {
        ok: false,
        provider: "claude",
        switched: false,
        rolledBack: true,
        keychainAclBlocked: true,
        error: "macOS 钥匙串授权被拒，请解锁钥匙串或允许访问后重试",
        summaryText: "",
      };
    }
    if (hostId === "host-home" && params?.provider === "codex") {
      state.homeActiveCodexId = "codex-home-bob-synced";
    }
    return {
      ok: true,
      provider: params?.provider || "codex",
      activeAccountId: params?.accountId || "codex-home-bob-synced",
      activeAccountLabel: "bo***@example.com",
      activeRemainPct: 92,
      switched: true,
      rolledBack: false,
      verifiedLiveIdentity: true,
      runningAgentsAffected: 2,
      restartedAgentKeys: ["host-home/hc:t1"],
      stillOnOldAccountKeys: ["host-home/hc:t2"],
      accounts: buildAccounts(hostId),
      summaryText: "",
    };
  }
  if (method === "accounts.recoverStuck") {
    return {
      ok: true,
      provider: params?.provider,
      scope: params?.scope || "all_provider_agents",
      resumed: [{ agentKey: "host-home/hc:t2", localId: "t2", harness: "codex", reason: "manual_restart" }],
      continued: [],
      skippedHealthy: [],
      failed: [],
      summaryText: "已重启 1 个活跃会话至新账号",
      durationMs: 18,
    };
  }
  if (method === "accounts.policy.get") {
    return { policy: { enabled: false, minRemainPct: 15, cooldownMs: 120_000, autoContinue: true, updatedAt: NOW } };
  }
  if (method === "host.usage") {
    const emptyRow = { key: "total", label: "total", costUsd: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
    return { window: params?.window || "7d", fetchedAt: NOW, available: true, hostId, total: emptyRow, byProject: [], byHarness: [], byModel: [], byDay: [] };
  }
  return {};
}
`;

const HARNESS_ENTRY = `
import React from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/settings-frame.css";
import "/src/styles/quotas-pricing.css";
import { ToastProvider } from "/src/components/PocketUI";
import { QuotasPane } from "/src/views/settings/QuotasPane";
import { liveStore, settingsStore } from "/src/lib/store";
import { resetAccountPoolSyncStateForTest } from "/src/lib/accountPoolSyncClient";
import { resetAccountRegistryStoreForTest } from "/src/lib/accountRegistryStore";

resetAccountPoolSyncStateForTest();
resetAccountRegistryStoreForTest();

window.fetch = async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });

settingsStore.set((s) => ({ ...s, server: "https://pocket.example.com", theme: "light" }));
liveStore.set((s) => ({
  ...s,
  link: "online",
  devices: {
    "host-home": { id: "host-home", name: "家里的 Mac", kind: "host", online: true, lastSeen: Date.now() },
    "host-mbp": { id: "host-mbp", name: "MacBook", kind: "host", online: true, lastSeen: Date.now() },
  },
  agents: {},
}));

window.__SET_THEME__ = (theme) => {
  document.documentElement.dataset.theme = theme;
  settingsStore.set((s) => ({ ...s, theme }));
};
window.__SET_THEME__("light");

createRoot(document.getElementById("root")).render(
  React.createElement(
    ToastProvider,
    null,
    React.createElement("div", { className: "e2e-shell" }, React.createElement(QuotasPane)),
  ),
);
`;

function createHarnessPlugin(): Plugin {
  const relayTarget = path.resolve(DESKTOP_ROOT, "src/lib/relay.ts");
  return {
    name: "b34-shared-pool-e2e-harness",
    enforce: "pre",
    resolveId(id, importer) {
      if (id === "/@b34-pool-entry.tsx") return "\0b34-pool-entry.tsx";
      if (id.includes("?real")) return null;
      if (importer && id.endsWith("/relay")) {
        const resolved = path.resolve(path.dirname(importer), `${id}.ts`);
        if (resolved === relayTarget) return "\0b34-pool-relay-stub";
      }
      if (id === "./relay" || id === "../lib/relay" || id === "../../lib/relay" || id === "/src/lib/relay") {
        if (!importer || path.resolve(path.dirname(importer), `${id}.ts`) === relayTarget || id === "/src/lib/relay") {
          return "\0b34-pool-relay-stub";
        }
      }
      return null;
    },
    load(id) {
      if (id === "\0b34-pool-entry.tsx") return HARNESS_ENTRY;
      if (id === "\0b34-pool-relay-stub") return RELAY_STUB;
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/__b34_pool_harness.html") {
          void server.transformIndexHtml("/__b34_pool_harness.html", HARNESS_HTML).then((html) => {
            res.statusCode = 200;
            res.setHeader("content-type", "text/html; charset=utf-8");
            res.end(html);
          });
          return;
        }
        next();
      });
    },
  };
}

describe("b34 Real Headless Chromium E2E: Shared Account Pool, Privacy Mask, Dedup & Truthful Switch", () => {
  test("real Chromium validates E2EE reveal, privacy toggle, 1-click dedup, E2EE cross-host sync, cross-host switch receipt, ACL error & zero-clipping geometry", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const port = await reserveLoopbackPort();
    const cacheDir = mkdtempSync(path.join(tmpdir(), "hp-b34-pool-vite-"));
    let server: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    try {
      server = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir,
        configFile: false,
        logLevel: "silent",
        plugins: [react(), createHarnessPlugin()],
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: {
            "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
          },
        },
        server: { host: "127.0.0.1", port, strictPort: true },
      });
      await server.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__b34_pool_harness.html`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-pane\"]'))", 15_000);
      await cdp.waitFor("document.querySelectorAll('[data-testid=\"quotas-provider-card\"]').length >= 2", 15_000);

      // 1. Switch to Tab 2 (`账号与订阅`) and verify E2EE decrypted clear emails + zero localStorage email persistence
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-tab-accounts"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-pool-sync-bar\"]'))", 8_000);
      await cdp.waitFor(
        "Array.from(document.querySelectorAll('[data-testid=\"quotas-account-display-name\"]')).some(el => el.textContent?.includes('alice.dev@example.com'))",
        8_000,
      );

      const initialTab2 = await cdp.evalJson<{
        displayNames: string[];
        storageDump: string;
        dedupBannerText: string;
        dupBadges: number;
      }>(`(() => ({
        displayNames: Array.from(document.querySelectorAll('[data-testid="quotas-account-display-name"]')).map(el => el.textContent?.trim() || ''),
        storageDump: JSON.stringify(window.localStorage),
        dedupBannerText: document.querySelector('[data-testid="quotas-dedup-banner"]')?.textContent?.trim() || '',
        dupBadges: document.querySelectorAll('[data-testid="quotas-account-duplicate-badge"]').length,
      }))()`);

      assert.ok(initialTab2.displayNames.includes("alice.dev@example.com"), "owner clear email must be revealed in memory");
      assert.ok(initialTab2.displayNames.includes("bob.backup@example.com"), "second host owner email must be revealed");
      assert.equal(initialTab2.storageDump.includes("alice.dev@example.com"), false, "revealed email must NEVER persist to localStorage");
      assert.equal(initialTab2.storageDump.includes("bob.backup@example.com"), false, "revealed email must NEVER persist to localStorage");
      assert.match(initialTab2.dedupBannerText, /发现\s*1\s*个重复账号/);
      assert.ok(initialTab2.dupBadges >= 2, "duplicate rows must carry '重复' badge");

      // 2. Toggle 1-click Privacy Mask -> verify maskedEmail + identityHint + reversible return
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-privacy-mask-toggle"]')?.click()`);
      await cdp.waitFor(
        "document.querySelector('[data-testid=\"quotas-privacy-mask-toggle\"]')?.getAttribute('aria-pressed') === 'true'",
        5_000,
      );
      const maskedState = await cdp.evalJson<{
        displayNames: string[];
        hints: string[];
        flag: string | null;
      }>(`(() => ({
        displayNames: Array.from(document.querySelectorAll('[data-testid="quotas-account-display-name"]')).map(el => el.textContent?.trim() || ''),
        hints: Array.from(document.querySelectorAll('[data-testid="quotas-account-identity-hint"]')).map(el => el.textContent?.trim() || ''),
        flag: window.localStorage.getItem('atmamis.quotas.privacyMask'),
      }))()`);
      assert.equal(maskedState.displayNames.includes("alice.dev@example.com"), false, "privacy mask must hide plaintext email");
      assert.ok(maskedState.displayNames.includes("al***@example.com"), "privacy mask must display maskedEmail");
      assert.ok(maskedState.hints.includes("尾号 7k · #8580"), "privacy mask must display collision-free identityHint");
      assert.equal(maskedState.flag, "1");

      // Reversible toggle back to clear owner email
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-privacy-mask-toggle"]')?.click()`);
      await cdp.waitFor(
        "Array.from(document.querySelectorAll('[data-testid=\"quotas-account-display-name\"]')).some(el => el.textContent?.includes('alice.dev@example.com'))",
        5_000,
      );

      // 3. Click 1-click Dedup (`合并重复账号`) -> verify `accounts.dedup` called & duplicate banner disappears
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-dedup-btn"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"quotas-dedup-banner\"]')", 6_000);
      const afterDedup = await cdp.evalJson<{ dupBadges: number; dedupCalled: boolean }>(`(() => ({
        dupBadges: document.querySelectorAll('[data-testid="quotas-account-duplicate-badge"]').length,
        dedupCalled: (window.__B34_POOL_CALLS__ || []).some(c => c.method === 'accounts.dedup'),
      }))()`);
      assert.equal(afterDedup.dedupCalled, true);
      assert.equal(afterDedup.dupBadges, 0);

      // 4. Test cross-host standby failover BEFORE pool sync? Actually let's test Tab 1 cross-host failover first!
      // Select `家里的 Mac` host filter on Tab 1 where Codex is 0% exhausted & has NO local standby yet (only MacBook has bob 92%)!
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-tab-overview"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-host-filter\"]'))", 5_000);
      await cdp.evalJson(`(() => {
        const pill = Array.from(document.querySelectorAll('[data-testid="quotas-host-filter"] button')).find(b => b.textContent?.includes('家里的 Mac'));
        pill?.click();
      })()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-standby-cross-host-badge\"]'))", 6_000);
      const crossBadgeText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="quotas-standby-cross-host-badge"]')?.textContent?.trim() || ''`,
      );
      assert.match(crossBadgeText, /来自\s*MacBook/);

      // Click cross-host switch -> executes E2EE 3-step pull + accounts.switchAndRecover (scope: stuck_and_idle)
      // and surfaces truthful SwitchReceiptActionBanner with `重启剩余 1 个活跃会话`!
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-quick-switch-best-btn"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-switch-receipt-banner\"]'))", 8_000);
      const receiptCheck = await cdp.evalJson<{
        receiptText: string;
        restartBtnText: string;
        methods: string[];
        switchScope: string | null;
      }>(`(() => {
        const calls = window.__B34_POOL_CALLS__ || [];
        const sw = calls.find(c => c.method === 'accounts.switchAndRecover');
        return {
          receiptText: document.querySelector('[data-testid="quotas-switch-receipt-banner"]')?.textContent?.trim() || '',
          restartBtnText: document.querySelector('[data-testid="quotas-restart-remaining-btn"]')?.textContent?.trim() || '',
          methods: calls.map(c => c.method),
          switchScope: sw?.params?.scope || null,
        };
      })()`);
      assert.match(receiptCheck.receiptText, /仍有\s*1\s*个活跃会话/);
      assert.match(receiptCheck.restartBtnText, /重启剩余\s*1\s*个活跃会话/);
      assert.equal(receiptCheck.switchScope, "stuck_and_idle");
      assert.ok(receiptCheck.methods.includes("accounts.sync.beginReceive"));
      assert.ok(receiptCheck.methods.includes("accounts.sync.exportSealed"));
      assert.ok(receiptCheck.methods.includes("accounts.sync.importSealed"));

      // Click 1-click restart remaining active sessions -> calls accounts.recoverStuck (`all_provider_agents`) & clears banner
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-restart-remaining-btn"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"quotas-switch-receipt-banner\"]')", 6_000);
      const recoverCheck = await cdp.evalJson<{ called: boolean; scope: string | null }>(`(() => {
        const rec = (window.__B34_POOL_CALLS__ || []).find(c => c.method === 'accounts.recoverStuck');
        return { called: Boolean(rec), scope: rec?.params?.scope || null };
      })()`);
      assert.equal(recoverCheck.called, true);
      assert.equal(recoverCheck.scope, "all_provider_agents");

      // 5. Switch back to Tab 2 (`全部` hosts) -> verify truthful `已同步至 2 台电脑` badge + Keychain ACL error honesty
      await cdp.evalJson(`(() => {
        document.querySelector('[data-testid="quotas-tab-accounts"]')?.click();
        const allPill = Array.from(document.querySelectorAll('[data-testid="quotas-host-filter"] button')).find(b => b.textContent?.includes('全部'));
        allPill?.click();
      })()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid=\"quotas-account-synced-badge\"]').length >= 1", 6_000);
      const syncedBadgeText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="quotas-account-synced-badge"]')?.textContent?.trim() || ''`,
      );
      assert.match(syncedBadgeText, /已同步至\s*2\s*台电脑/);

      // Click `同步账号池 (2 台)` toolbar button -> verifies full multi-host E2EE sync & honest feedback
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-sync-pool-btn"]')?.click()`);
      await cdp.waitFor(
        "/已端到端同步至\\s*2\\s*台电脑/.test(document.querySelector('[data-testid=\"quotas-account-feedback\"]')?.textContent || '')",
        6_000,
      );

      // Trigger Keychain ACL blocked switch on `dave.acl@example.com` and verify explicit error banner
      await cdp.evalJson(`(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid="quotas-switch-account-row"]'));
        const daveRow = rows.find(r => r.textContent?.includes('dave.acl@example.com') || r.textContent?.includes('da***@example.com'));
        daveRow?.querySelector('[data-testid="quotas-switch-account-btn"]')?.click();
      })()`);
      await cdp.waitFor(
        "Boolean(document.querySelector('[data-testid=\"quotas-account-feedback\"].is-error'))",
        6_000,
      );
      const aclText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="quotas-account-feedback"]')?.textContent?.trim() || ''`,
      );
      assert.match(aclText, /钥匙串/);

      // 6. Real-Browser Geometry & Visual Hygiene Matrix: (1440x900, 960x720) x (light, dark)
      for (const vp of [{ w: 1440, h: 900 }, { w: 960, h: 720 }]) {
        await cdp.setViewport(vp.w, vp.h);
        for (const theme of ["light", "dark"]) {
          await cdp.evalJson(`window.__SET_THEME__(${JSON.stringify(theme)})`);
          await cdp.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          const geom = await cdp.evalJson<{
            overflowX: number;
            clipped: string[];
            occluded: string[];
            nativeControls: number;
            hasEmoji: boolean;
          }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const clipped = [];
            const occluded = [];
            for (const el of document.querySelectorAll('button, [role="tab"]')) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < -1 || r.right > vw + 1) clipped.push((el.getAttribute('data-testid') || el.textContent || '').trim());
              if (r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= vw) {
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                  occluded.push((el.getAttribute('data-testid') || el.textContent || '').trim());
                }
              }
            }
            return {
              overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              clipped,
              occluded,
              nativeControls: document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length,
              hasEmoji: /\\p{Extended_Pictographic}/u.test(document.body.textContent || ''),
            };
          })()`);
          assert.ok(geom.overflowX <= 2, `${vp.w}x${vp.h} ${theme} overflowX=${geom.overflowX}`);
          assert.deepEqual(geom.clipped, [], `${vp.w}x${vp.h} ${theme} clipped controls`);
          assert.deepEqual(geom.occluded, [], `${vp.w}x${vp.h} ${theme} occluded controls`);
          assert.equal(geom.nativeControls, 0, `${vp.w}x${vp.h} ${theme} native controls`);
          assert.equal(geom.hasEmoji, false, `${vp.w}x${vp.h} ${theme} emoji found`);
        }
      }

      assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
      assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (server) await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
