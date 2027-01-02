import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ACCOUNT_SYNC_SESSION_TTL_MS,
  assertZeroSecretRegisteredAccountView,
  computeCanonicalEmailHash,
  containsRawEmail,
  generateAccountSyncKeypair,
  openAccountRevealLabels,
} from "@herdr-pocket/protocol";
import { AccountRegistryManager } from "../src/accountRegistry.ts";
import { AccountPoolSyncHostController, isAuthorizedOwnerViewerCaller } from "../src/accountPoolSyncHost.ts";
import { AGY_LEGACY_TOKEN_FILE, AGY_UNIFIED_TOKEN_FILE } from "../src/accountVaultAgy.ts";

const BASE_NOW = Date.UTC(2027, 0, 2, 14, 0, 0);

function makeHostWorkspace(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const vaultRoot = join(root, "vault");
  const homeDir = join(root, "home");
  mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".gemini", "antigravity"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".codex"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".claude"), { recursive: true, mode: 0o700 });
  return { root, vaultRoot, homeDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig_test_only`;
}

function makeAgyUnified(email: string, tokSuffix: string): string {
  return JSON.stringify({
    auth_method: "oauth",
    id_token_email: email,
    tier_display_name: "Google AI Ultra",
    token: { access_token: ["ya29", tokSuffix].join("."), refresh_token: ["1//0g", tokSuffix].join("_") },
    unified: true,
    writer_id: "agy-cli-test",
  });
}

function makeAgyLegacy(email: string, sub: string, tokSuffix: string): string {
  return JSON.stringify({
    auth_method: "oauth",
    id_token: makeFakeJwt({ email, sub }),
    id_token_email: email,
    token: { access_token: ["ya29", tokSuffix].join("."), refresh_token: ["1//0g", tokSuffix].join("_") },
  });
}

describe("Canonical dedup, non-email identityHint, owner-only E2EE reveal & cross-host pool sync", () => {
  test("Email-first keying prevents legacy vs -unified duplicates; lazy backfill + dedup merges pre-existing split vaults cleanly", async () => {
    const ws = makeHostWorkspace("hp-b34-dedup-");
    try {
      const cliUnified = join(ws.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
      const legacyOld = join(ws.homeDir, ".gemini", "antigravity", AGY_LEGACY_TOKEN_FILE);

      // 1. Live capture of legacy followed by -unified for the SAME email merges automatically!
      const mgr = new AccountRegistryManager({ vaultRoot: ws.vaultRoot, homeDir: ws.homeDir, platform: "linux", now: () => BASE_NOW });
      writeFileSync(legacyOld, makeAgyLegacy("same.user@example.com", "sub-legacy-99", "leg99"), { mode: 0o600 });
      const cap1 = await mgr.captureCurrent("google", "主力号");
      assert.equal(cap1.accounts.length, 1);

      writeFileSync(cliUnified, makeAgyUnified("same.user@example.com", "uni99"), { mode: 0o600 });
      const cap2 = await mgr.captureCurrent("google");
      assert.equal(cap2.accounts.length, 1, "legacy and -unified for the same email must share canonical accountKey");
      assert.equal(cap2.accounts[0]!.label, "主力号", "custom alias must survive unified upgrade");

      // 2. Two distinct emails sharing the same maskedEmail (`cr***@example.com`) produce distinct non-email identityHints!
      writeFileSync(cliUnified, makeAgyUnified("cr.one@example.com", "cr1"), { mode: 0o600 });
      await mgr.captureCurrent("google");
      writeFileSync(cliUnified, makeAgyUnified("cr.two@example.com", "cr2"), { mode: 0o600 });
      await mgr.captureCurrent("google");
      const allViews = await mgr.listAccounts({ provider: "google", sweepStandby: false });
      const crViews = allViews.filter((a) => a.maskedEmail === "cr***@example.com");
      assert.equal(crViews.length, 2);
      assert.notEqual(crViews[0]!.identityHint, crViews[1]!.identityHint, "collision-free identityHint must distinguish identical masked emails");
      for (const v of allViews) {
        assert.equal(containsRawEmail(v.identityHint), false);
        assert.deepEqual(assertZeroSecretRegisteredAccountView(v).violations, []);
      }

      // 3. Pre-existing legacy vault with real-world duplicate split (legacy stale 99.3% vs -unified 0.5%)
      const googleDir = join(ws.vaultRoot, "google");
      const slotsDir = join(googleDir, "slots");
      const legacyId = "e58854c8-legacy";
      const unifiedId = "f3eaa258-unified";
      const dupEmail = "dup.owner@example.com";
      const dupHash = computeCanonicalEmailHash("google", dupEmail);

      writeFileSync(
        join(slotsDir, `${legacyId}.cred.json`),
        JSON.stringify({ schemaVersion: 1, provider: "google", storageKind: "bundle", targetPath: legacyOld, rawContent: makeAgyLegacy(dupEmail, "sub-dup-1", "dupLeg"), capturedAt: BASE_NOW - 10_000 }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(slotsDir, `${unifiedId}.cred.json`),
        JSON.stringify({ schemaVersion: 1, provider: "google", storageKind: "bundle", targetPath: cliUnified, rawContent: makeAgyUnified(dupEmail, "dupUni"), capturedAt: BASE_NOW - 1_000 }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(googleDir, "registry.json"),
        JSON.stringify({
          schemaVersion: 1,
          provider: "google",
          activeAccountId: "other-unrelated",
          updatedAt: BASE_NOW,
          accounts: [
            { id: legacyId, provider: "google", accountKey: "legacy_sub_key01", label: "我的别名号", maskedEmail: "du***@example.com", plan: "Google AI Ultra", status: "ok", primaryRemainPct: 99.3, lastSeenAt: BASE_NOW - 10_000, credHash: "h1" },
            { id: unifiedId, provider: "google", accountKey: dupHash, label: "du***@example.com", maskedEmail: "du***@example.com", plan: "Google AI Ultra", status: "ok", primaryRemainPct: 0.5, lastSeenAt: BASE_NOW - 1_000, credHash: "h2" },
          ],
        }),
        { mode: 0o600 },
      );

      // List lazily backfills canonicalEmailHash & annotates duplicates (without deleting live file!)
      rmSync(cliUnified, { force: true });
      rmSync(legacyOld, { force: true });
      const freshMgr = new AccountRegistryManager({ vaultRoot: ws.vaultRoot, homeDir: ws.homeDir, platform: "linux", now: () => BASE_NOW });
      const beforeDedup = await freshMgr.listAccounts({ provider: "google", forceRefresh: true, sweepStandby: false });
      assert.equal(beforeDedup.length, 2);
      assert.equal(beforeDedup[0]!.canonicalEmailHash, dupHash);
      assert.equal(beforeDedup[1]!.canonicalEmailHash, dupHash);
      assert.equal(beforeDedup[0]!.duplicateCount, 2);
      assert.equal(beforeDedup[0]!.duplicateGroupId, beforeDedup[1]!.duplicateGroupId);

      // Dry-run reports merge without deleting
      const dry = await freshMgr.dedupAccounts({ provider: "google", dryRun: true });
      assert.equal(dry.mergedCount, 1);
      assert.equal(dry.accounts.length, 2);

      // Real dedup keeps `-unified` winner over stale legacy `99.3%`, preserves custom alias `"我的别名号"`, and removes loser slot file!
      const merged = await freshMgr.dedupAccounts({ provider: "google" });
      assert.equal(merged.ok, true);
      assert.equal(merged.mergedCount, 1);
      assert.equal(merged.mergedGroups[0]!.keptAccountId, unifiedId);
      assert.deepEqual(merged.mergedGroups[0]!.removedAccountIds, [legacyId]);
      assert.equal(merged.accounts.length, 1);
      assert.equal(merged.accounts[0]!.id, unifiedId);
      assert.equal(merged.accounts[0]!.label, "我的别名号", "custom alias from loser must be preserved on winner");
      assert.equal(merged.accounts[0]!.primaryRemainPct, 0.5, "stale legacy 99.3% must not overwrite real -unified 0.5%");
      assert.equal(merged.accounts[0]!.duplicateCount, undefined);
      assert.equal(existsSync(join(slotsDir, `${legacyId}.cred.json`)), false, "loser credential file must be shredded");
    } finally {
      ws.cleanup();
    }
  });

  test("Owner-only E2EE cross-host sync & revealLabels: zero plaintext on wire, single-use 60s TTL, preserves target active slot, rejects shared viewers & tamper/replay", async () => {
    const wsA = makeHostWorkspace("hp-b34-sync-a-");
    const wsB = makeHostWorkspace("hp-b34-sync-b-");
    try {
      let nowMs = BASE_NOW;
      const mgrA = new AccountRegistryManager({ vaultRoot: wsA.vaultRoot, homeDir: wsA.homeDir, platform: "linux", now: () => nowMs, hostId: () => "host-a" });
      const mgrB = new AccountRegistryManager({ vaultRoot: wsB.vaultRoot, homeDir: wsB.homeDir, platform: "linux", now: () => nowMs, hostId: () => "host-b" });

      const ownerCheck = (hostDeviceId: string) => (from: string) =>
        isAuthorizedOwnerViewerCaller(from, {
          hostDeviceId,
          getDeviceKind: (id) => (id === "viewer-owner-1" ? "viewer" : id === "host-a" || id === "host-b" ? "host" : undefined),
        });

      const syncA = new AccountPoolSyncHostController({ registry: mgrA, hostId: () => "host-a", now: () => nowMs, isOwnerCaller: ownerCheck("host-a") });
      const syncB = new AccountPoolSyncHostController({ registry: mgrB, hostId: () => "host-b", now: () => nowMs, isOwnerCaller: ownerCheck("host-b") });

      // Seed Host A with 2 accounts (alpha + beta)
      const aUnified = join(wsA.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
      const alphaTok = makeAgyUnified("alpha.secret@example.com", "secretAlpha999");
      const betaTok = makeAgyUnified("beta.secret@example.com", "secretBeta888");
      writeFileSync(aUnified, alphaTok, { mode: 0o600 });
      const idAlphaA = (await mgrA.captureCurrent("google", "主力A")).captured[0]!.id;
      writeFileSync(aUnified, betaTok, { mode: 0o600 });
      const idBetaA = (await mgrA.captureCurrent("google", "高额备用B")).captured[0]!.id;

      // Seed Host B with 1 active account (gamma) -> sync MUST NOT clobber gamma as active!
      const bUnified = join(wsB.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
      const gammaTok = makeAgyUnified("gamma.local@example.com", "localGamma777");
      writeFileSync(bUnified, gammaTok, { mode: 0o600 });
      const idGammaB = (await mgrB.captureCurrent("google", "本机活跃C")).captured[0]!.id;

      // 1. Shared viewer, relay & peer hosts strictly forbidden on revealLabels & sync RPCs!
      const viewerKp = generateAccountSyncKeypair();
      for (const unauthorizedCaller of ["relay", "share:link-123", "guest:abc", "host-b"]) {
        const deniedReveal = await syncA.revealLabels({ sessionId: "rev-denied", viewerPublicKeyB64: viewerKp.publicKeyB64 }, unauthorizedCaller);
        assert.equal(deniedReveal.ok, false);
        assert.equal(deniedReveal.errorCode, "forbidden");
      }
      for (const unauthorizedCaller of ["relay", "share:link-123", "guest:abc", "host-a"]) {
        const deniedBegin = syncB.beginReceive({ sourceHostId: "host-a" }, unauthorizedCaller);
        assert.equal(deniedBegin.ok, false);
      }

      // 2. Owner viewer reveals plaintext emails E2EE-sealed (zero raw emails on wire!)
      const revealRes = await syncA.revealLabels({ provider: "google", sessionId: "rev-ok-1", viewerPublicKeyB64: viewerKp.publicKeyB64 }, "viewer-owner-1");
      assert.equal(revealRes.ok, true);
      assert.equal(revealRes.revealedCount, 2);
      assert.ok(revealRes.sealed);
      const revealWire = JSON.stringify(revealRes);
      assert.equal(revealWire.includes("alpha.secret@example.com"), false, "wire payload must NEVER contain plaintext email");
      assert.equal(revealWire.includes("beta.secret@example.com"), false);
      const openedReveal = openAccountRevealLabels({ hostId: "host-a", sessionId: "rev-ok-1", viewerPrivateKey: viewerKp.privateKey, sealed: revealRes.sealed });
      assert.equal(openedReveal.emailsByAccountId[idAlphaA], "alpha.secret@example.com");
      assert.equal(openedReveal.emailsByAccountId[idBetaA], "beta.secret@example.com");

      // 3. Full E2EE cross-host sync (Host A -> Host B via viewer-owner-1)
      const begin = syncB.beginReceive({ sourceHostId: "host-a", provider: "google" }, "viewer-owner-1");
      assert.equal(begin.ok, true);
      assert.equal(begin.targetHostId, "host-b");

      const exported = await syncA.exportSealed(
        { targetHostId: "host-b", sessionId: begin.sessionId, recipientPublicKeyB64: begin.recipientPublicKeyB64, provider: "google" },
        "viewer-owner-1",
      );
      assert.equal(exported.ok, true);
      assert.equal(exported.itemCount, 2);
      assert.ok(exported.sealed);
      const syncWire = JSON.stringify(exported);
      assert.equal(syncWire.includes("secretAlpha999"), false, "sync wire payload must NEVER leak OAuth tokens");
      assert.equal(syncWire.includes("alpha.secret@example.com"), false, "sync wire payload must NEVER leak plaintext emails");

      const imported = await syncB.importSealed({ sourceHostId: "host-a", sessionId: begin.sessionId, sealed: exported.sealed }, "viewer-owner-1");
      assert.equal(imported.ok, true);
      assert.equal(imported.imported, 2);
      assert.equal(imported.accounts.length, 3);
      assert.equal(imported.accounts.find((a) => a.isActive)?.id, idGammaB, "target host active login must NOT be clobbered");
      assert.equal(readFileSync(bUnified, "utf8"), gammaTok, "target live credential file must remain untouched");

      // Imported standby slot on Host B has 0o600 permissions and is immediately switchable!
      const betaOnB = imported.accounts.find((a) => a.canonicalEmailHash === computeCanonicalEmailHash("google", "beta.secret@example.com"))!;
      assert.ok(betaOnB);
      assert.equal(betaOnB.label, "高额备用B");
      if (process.platform !== "win32") {
        assert.equal(statSync(join(wsB.vaultRoot, "google", "slots", `${betaOnB.id}.cred.json`)).mode & 0o777, 0o600);
      }
      const swOnB = await mgrB.switchAccount("google", betaOnB.id);
      assert.equal(swOnB.ok, true);
      assert.equal(readFileSync(bUnified, "utf8"), betaTok);

      // 4. Replay of single-use sessionId MUST fail!
      const replay = await syncB.importSealed({ sourceHostId: "host-a", sessionId: begin.sessionId, sealed: exported.sealed }, "viewer-owner-1");
      assert.equal(replay.ok, false);

      // 5. Expired receive session (> 60s TTL) MUST fail!
      const beginExp = syncB.beginReceive({ sourceHostId: "host-a", provider: "google" }, "viewer-owner-1");
      const expBundle = await syncA.exportSealed(
        { targetHostId: "host-b", sessionId: beginExp.sessionId, recipientPublicKeyB64: beginExp.recipientPublicKeyB64, provider: "google" },
        "viewer-owner-1",
      );
      nowMs += ACCOUNT_SYNC_SESSION_TTL_MS + 1_000;
      const expiredImport = await syncB.importSealed({ sourceHostId: "host-a", sessionId: beginExp.sessionId, sealed: expBundle.sealed! }, "viewer-owner-1");
      assert.equal(expiredImport.ok, false);

      // 6. Tampered ciphertext fails AEAD authentication!
      const beginTamper = syncB.beginReceive({ sourceHostId: "host-a", provider: "google" }, "viewer-owner-1");
      const tamperBundle = await syncA.exportSealed(
        { targetHostId: "host-b", sessionId: beginTamper.sessionId, recipientPublicKeyB64: beginTamper.recipientPublicKeyB64, provider: "google" },
        "viewer-owner-1",
      );
      const corrupted = {
        ...tamperBundle.sealed!,
        envelope: {
          ...tamperBundle.sealed!.envelope,
          ciphertext: `A${tamperBundle.sealed!.envelope.ciphertext.slice(1)}`,
        },
      };
      const tamperRes = await syncB.importSealed({ sourceHostId: "host-a", sessionId: beginTamper.sessionId, sealed: corrupted }, "viewer-owner-1");
      assert.equal(tamperRes.ok, false);
      syncA.stop();
      syncB.stop();
    } finally {
      wsA.cleanup();
      wsB.cleanup();
    }
  });
});
