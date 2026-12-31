/**
 * Permanent E2EE Relay + Protocol regression suite (`v0.3.46-beta.32` Bug 2):
 * 1. Exact reproduction of real-device `GET /v1/tea/vault?accountId=default -> HTTP 403 vault_account_mismatch`
 *    when a sibling device on the SAME account holds a stale `tea_device_bindings.identity_id !== vault.identity_id`:
 *    - Relay now returns HTTP 200 with `staleDeviceBinding: true` + `accountId` so the device self-heals
 *      (both via sync key AND via X25519 device key grant), rebinds to the active identity, and cleanly
 *      previews & accepts incoming partner invite deep links.
 * 2. Non-`default` bound account auto-resolution (calling `TeaHouseEngine` without hardcoded `accountId`)
 *    plus legacy Relay 403 fallback via `/v1/tea/bootstrap` — while keeping cross-account attacker
 *    isolation strictly 403 `vault_account_mismatch`.
 * 3. First-launch multi-device `PUT /v1/tea/vault` race (`409 vault_identity_conflict` / winning vault returned
 *    from `POST /v1/tea/identity`) converges onto the winning identity instead of leaving a split-brain binding.
 * 4. Self-invite preview is rejected early with a clear Chinese error before opening a confirm modal.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  TeaHouseEngine,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  signTeaDeviceBindProof,
  type TeaTransport,
  type TeaTransportRequestOptions,
  type TeaVaultGetResponse,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

function makeHttpTransport(port: number, token: string): TeaTransport {
  return {
    async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
      if (!res.ok) {
        const err = new Error(json.error?.message || `HTTP ${res.status}`) as Error & { status?: number; code?: string };
        err.status = res.status;
        err.code = json.error?.code;
        throw err;
      }
      return json;
    },
  };
}

test("same-account stale device binding self-heals instead of 403 bricking vault & partner invite deep-links", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b32-tea-stale-binding-"));
  const dbPath = path.join(dir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-b32-stale-test",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const devA = relay.store.createDevice({ kind: "viewer", name: "Primary Mac" });
  const devB = relay.store.createDevice({ kind: "viewer", name: "Stale Sibling Mac" });
  const devC = relay.store.createDevice({ kind: "viewer", name: "Stale Sibling iPhone" });
  const carolDev = relay.store.createDevice({ kind: "viewer", name: "Carol Phone" });

  const sharedSyncKey = generateTeaVaultSyncKey();
  const aliceA = new TeaHouseEngine({
    transport: makeHttpTransport(port, devA.token),
    deviceId: devA.device.id,
    pairSecret: sharedSyncKey,
    displayName: "小羊主端",
  });
  const aliceId = await aliceA.init();

  // Inject the EXACT stale same-account binding state seen in real-device diagnostics:
  // devB & devC bound to OLD_ID under account_id = "default" while tea_device_vault holds aliceId.
  const staleKeys = generateTeaIdentityKeys();
  relay.tea.registerIdentityAndBindDevice({
    deviceId: devB.device.id,
    accountId: "default",
    displayName: "旧身份",
    signPublicKey: staleKeys.signPublicKey,
    dhPublicKey: staleKeys.dhPublicKey,
    proofSignature: signTeaDeviceBindProof(staleKeys, devB.device.id),
  });
  relay.tea.registerIdentityAndBindDevice({
    deviceId: devC.device.id,
    accountId: "default",
    displayName: "旧身份",
    signPublicKey: staleKeys.signPublicKey,
    dhPublicKey: staleKeys.dhPublicKey,
    proofSignature: signTeaDeviceBindProof(staleKeys, devC.device.id),
  });
  assert.notEqual(staleKeys.identityId, aliceId.identityId);

  // 1. Direct GET /v1/tea/vault?accountId=default from stale same-account device MUST return 200 (NOT 403!)
  const vaultHttp = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=default`, {
    headers: { authorization: `Bearer ${devB.token}` },
  });
  assert.equal(vaultHttp.status, 200, "same-account stale binding must NOT return 403 vault_account_mismatch");
  const vaultJson = (await vaultHttp.json()) as TeaVaultGetResponse;
  assert.equal(vaultJson.accountId, "default");
  assert.equal(vaultJson.staleDeviceBinding, true);
  assert.equal(vaultJson.vault?.identityId, aliceId.identityId);

  // 2. Sibling devB self-heals with sharedSyncKey, rebinds to aliceId, and accepts Carol's invite deep-link
  const aliceB = new TeaHouseEngine({
    transport: makeHttpTransport(port, devB.token),
    deviceId: devB.device.id,
    pairSecret: sharedSyncKey,
  });
  const healedB = await aliceB.init();
  assert.equal(healedB.identityId, aliceId.identityId);

  const carol = new TeaHouseEngine({
    transport: makeHttpTransport(port, carolDev.token),
    deviceId: carolDev.device.id,
    accountId: "acct_carol",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "小狐狸",
  });
  await carol.init();
  const created = await carol.createInvite("dm");
  // Self-invite preview MUST fail early before opening any confirm modal
  await assert.rejects(() => carol.previewInvite(created.url), /自己/);

  const previewed = await aliceB.previewInvite(created.url);
  assert.equal(previewed.preview.creator.displayName, "小狐狸");
  const accepted = await aliceB.acceptInvite(created.url);
  assert.equal(accepted.peer.identityId, carol.getSnapshot().identity?.identityId);

  // 3. Sibling devC with stale binding AND unknown sync key self-heals via X25519 device key grant from devA
  const aliceC = new TeaHouseEngine({
    transport: makeHttpTransport(port, devC.token),
    deviceId: devC.device.id,
    pairSecret: generateTeaVaultSyncKey(),
    deviceGrantFastWaitMs: 0,
  });
  await assert.rejects(() => aliceC.init({ allowSilentEmptyShellHeal: false }), /同步加密钥匙/);
  assert.equal(aliceC.getSnapshot().vaultLocked, true);
  const grantedCount = await aliceA.processPendingDeviceGrants();
  assert.equal(grantedCount, 1);
  const unlocked = await aliceC.pollPendingDeviceGrant();
  assert.equal(unlocked, true);
  assert.equal(aliceC.getSnapshot().identity?.identityId, aliceId.identityId);

  // Verify SQLite binding rows all converged onto aliceId
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare("SELECT device_id, identity_id, account_id FROM tea_device_bindings WHERE device_id IN (?, ?, ?)")
      .all(devA.device.id, devB.device.id, devC.device.id) as Array<{
      device_id: string;
      identity_id: string;
      account_id: string;
    }>;
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.account_id, "default");
      assert.equal(row.identity_id, aliceId.identityId);
    }
  } finally {
    ro.close();
  }
});

test("non-default bound account auto-resolves without 403, legacy Relay 403 recovers via bootstrap, and cross-account attacker stays 403", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b32-tea-custom-acct-"));
  const relay = new Relay({
    dbPath: path.join(dir, "relay.db"),
    adminToken: "admin-b32-relay-test",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const devCustom = relay.store.createDevice({ kind: "viewer", name: "Custom Acct Device" });
  const devAttacker = relay.store.createDevice({ kind: "viewer", name: "Attacker Device" });
  const syncKey = generateTeaVaultSyncKey();

  // First bind devCustom under non-default account "acct_team_alpha"
  const initialEngine = new TeaHouseEngine({
    transport: makeHttpTransport(port, devCustom.token),
    deviceId: devCustom.device.id,
    accountId: "acct_team_alpha",
    pairSecret: syncKey,
    displayName: "阿尔法伙伴",
  });
  const customId = await initialEngine.init();

  // Reboot client WITHOUT passing accountId (matching Desktop & Mobile production code) -> must NOT 403!
  const rebootedEngine = new TeaHouseEngine({
    transport: makeHttpTransport(port, devCustom.token),
    deviceId: devCustom.device.id,
    pairSecret: syncKey,
  });
  const rebootedId = await rebootedEngine.init();
  assert.equal(rebootedId.identityId, customId.identityId);
  assert.equal(rebootedId.accountId, "acct_team_alpha");

  // Cross-account attacker bound to "acct_attacker" MUST STILL get 403 on explicit ?accountId=acct_team_alpha or default
  const attacker = new TeaHouseEngine({
    transport: makeHttpTransport(port, devAttacker.token),
    deviceId: devAttacker.device.id,
    accountId: "acct_attacker",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "攻击者",
  });
  await attacker.init();
  for (const forbiddenAcct of ["acct_team_alpha", "default"]) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=${encodeURIComponent(forbiddenAcct)}`, {
      headers: { authorization: `Bearer ${devAttacker.token}` },
    });
    assert.equal(res.status, 403, `cross-account access to ${forbiddenAcct} MUST remain 403`);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "vault_account_mismatch");
  }

  // Legacy Relay fallback: if GET /v1/tea/vault throws 403 vault_account_mismatch, auto-account client
  // queries /v1/tea/bootstrap, discovers acct_team_alpha, and retries /v1/tea/vault?accountId=acct_team_alpha.
  const baseTransport = makeHttpTransport(port, devCustom.token);
  let legacySimulatedOnce = false;
  const legacyTransport: TeaTransport = {
    async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
      if (reqPath === "/v1/tea/vault" && !legacySimulatedOnce) {
        legacySimulatedOnce = true;
        throw Object.assign(new Error("当前设备已绑定其他账号，禁止读取该密钥保险箱"), {
          status: 403,
          code: "vault_account_mismatch",
        });
      }
      return baseTransport.request<T>(reqPath, opts);
    },
  };
  const legacyRecovered = new TeaHouseEngine({
    transport: legacyTransport,
    deviceId: devCustom.device.id,
    pairSecret: syncKey,
  });
  const recoveredId = await legacyRecovered.init();
  assert.equal(legacySimulatedOnce, true);
  assert.equal(recoveredId.identityId, customId.identityId);
});

test("first-launch multi-device vault race converges onto winning identity instead of leaving split-brain binding", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b32-tea-race-"));
  const relay = new Relay({
    dbPath: path.join(dir, "relay.db"),
    adminToken: "admin-b32-relay-test",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const devWinner = relay.store.createDevice({ kind: "viewer", name: "Winner Mac" });
  const devRacer = relay.store.createDevice({ kind: "viewer", name: "Racer Mac" });
  const syncKey = generateTeaVaultSyncKey();

  const winner = new TeaHouseEngine({
    transport: makeHttpTransport(port, devWinner.token),
    deviceId: devWinner.device.id,
    pairSecret: syncKey,
    displayName: "首启赢家",
  });
  const winnerId = await winner.init();

  // Simulate devRacer having seen GET /v1/tea/vault -> null BEFORE winner uploaded its vault
  const realTransport = makeHttpTransport(port, devRacer.token);
  let spoofedInitialEmptyVault = false;
  const racingTransport: TeaTransport = {
    async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
      if (reqPath.startsWith("/v1/tea/vault") && (!opts?.method || opts.method === "GET") && !spoofedInitialEmptyVault) {
        spoofedInitialEmptyVault = true;
        return {
          vault: null,
          identity: null,
          accountId: "default",
          hasSocialData: false,
          peerCount: 0,
          roomCount: 0,
          groupCount: 0,
          messageCount: 0,
          boundDeviceNames: [],
        } as T;
      }
      return realTransport.request<T>(reqPath, opts);
    },
  };

  const racer = new TeaHouseEngine({
    transport: racingTransport,
    deviceId: devRacer.device.id,
    pairSecret: syncKey,
  });
  const racerId = await racer.init();
  assert.equal(spoofedInitialEmptyVault, true);
  assert.equal(racerId.identityId, winnerId.identityId, "racing second device MUST converge onto winner identity");
});
