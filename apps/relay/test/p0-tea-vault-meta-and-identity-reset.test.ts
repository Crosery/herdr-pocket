/**
 * Permanent P0 Regression & Security Suite for Tea Circle Vault Metadata & Identity Reset (`v0.3.46`):
 * - `GET /v1/tea/vault`: exact non-sensitive metadata (`hasSocialData`, `peerCount`, `roomCount`,
 *   `groupCount`, `messageCount`, `boundDeviceNames` deduplicated), zero private-key / plaintext leak
 * - `POST /v1/tea/identity/reset`: strict viewer auth (unauthenticated / host / admin rejected),
 *   strict `{ confirmReset: true }` enforcement (missing/false/string/number -> 400),
 *   strict cross-account isolation (403 `vault_account_mismatch`, zero collateral wipe),
 *   atomic cleanup of all 9 Tea tables with zero orphan rows, WS `tea_event` (`identity_reset`) broadcast,
 *   and immediate fresh client-side E2EE identity creation + vault upload + invite & message round-trip.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  TeaHouseEngine,
  generateTeaVaultSyncKey,
  type ServerFrame,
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
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
      if (!res.ok) {
        const err = new Error(json.error?.message || `HTTP ${res.status}`) as Error & {
          status?: number;
          code?: string;
        };
        err.status = res.status;
        err.code = json.error?.code;
        throw err;
      }
      return json;
    },
  };
}

async function openViewerWs(port: number, token: string): Promise<{
  frames: ServerFrame[];
  close: () => void;
}> {
  const frames: ServerFrame[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS connect timeout")), 5_000);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("WS connect error"));
      },
      { once: true },
    );
  });
  ws.addEventListener("message", (ev) => {
    try {
      frames.push(JSON.parse(String(ev.data)) as ServerFrame);
    } catch {
      // ignore non-JSON frames
    }
  });
  return {
    frames,
    close: () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function waitForFrame(
  frames: ServerFrame[],
  predicate: (f: ServerFrame) => boolean,
  timeoutMs = 3_000,
): Promise<ServerFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for WS frame. Seen: ${JSON.stringify(frames.map((f) => f.type))}`);
}

test("GET /v1/tea/vault exposes exact non-sensitive metadata (empty shell vs real data + deduplicated boundDeviceNames) with zero secret leak", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-vault-meta-"));
  const dbPath = path.join(tmpDir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-vault-meta-test",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const macOld = relay.store.createDevice({ kind: "viewer", name: "我的 Mac 2" });
  const macOldDupName = relay.store.createDevice({ kind: "viewer", name: "我的 Mac 2" });
  const iphone = relay.store.createDevice({ kind: "viewer", name: "我的 iPhone" });
  const macNewUnbound = relay.store.createDevice({ kind: "viewer", name: "新 MacBook" });
  const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });

  // 1. Before any initialization -> empty defaults
  const preRes = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=default`, {
    headers: { authorization: `Bearer ${macNewUnbound.token}` },
  });
  assert.equal(preRes.status, 200);
  const preBody = (await preRes.json()) as TeaVaultGetResponse;
  assert.equal(preBody.vault, null);
  assert.equal(preBody.identity, null);
  assert.equal(preBody.hasSocialData, false);
  assert.equal(preBody.peerCount, 0);
  assert.equal(preBody.roomCount, 0);
  assert.equal(preBody.groupCount, 0);
  assert.equal(preBody.messageCount, 0);
  assert.deepEqual(preBody.boundDeviceNames, []);

  // 2. Empty-shell vault created on "我的 Mac 2" (0 peers, 0 rooms, 0 messages)
  const aliceSyncKey = generateTeaVaultSyncKey();
  const aliceOld = new TeaHouseEngine({
    transport: makeHttpTransport(port, macOld.token),
    deviceId: macOld.device.id,
    accountId: "default",
    pairSecret: aliceSyncKey,
    displayName: "林小羊",
  });
  const aliceId = await aliceOld.init();

  // Bind a second device with the same name and a third with a distinct name -> must deduplicate!
  const aliceDup = new TeaHouseEngine({
    transport: makeHttpTransport(port, macOldDupName.token),
    deviceId: macOldDupName.device.id,
    accountId: "default",
    pairSecret: aliceSyncKey,
  });
  await aliceDup.init();
  const alicePhone = new TeaHouseEngine({
    transport: makeHttpTransport(port, iphone.token),
    deviceId: iphone.device.id,
    accountId: "default",
    pairSecret: aliceSyncKey,
  });
  await alicePhone.init();

  // Unbound new Mac inspects GET /v1/tea/vault -> gets empty-shell metadata
  const shellRes = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=default`, {
    headers: { authorization: `Bearer ${macNewUnbound.token}` },
  });
  assert.equal(shellRes.status, 200);
  const shellRaw = await shellRes.text();
  const shellBody = JSON.parse(shellRaw) as TeaVaultGetResponse;
  assert.ok(shellBody.vault);
  assert.equal(shellBody.identity?.identityId, aliceId.identityId);
  assert.equal(shellBody.hasSocialData, false);
  assert.equal(shellBody.peerCount, 0);
  assert.equal(shellBody.roomCount, 0);
  assert.equal(shellBody.groupCount, 0);
  assert.equal(shellBody.messageCount, 0);
  assert.deepEqual(shellBody.boundDeviceNames, ["我的 Mac 2", "我的 iPhone"]);
  // Zero private key / sync key / token leak
  assert.equal(shellRaw.includes(aliceSyncKey), false);
  assert.equal(shellRaw.includes(aliceOld.getIdentityKeys()!.signPrivateKey), false);
  assert.equal(shellRaw.includes(aliceOld.getIdentityKeys()!.dhPrivateKey), false);
  assert.equal(shellRaw.includes(macOld.token), false);

  // New unbound engine attempting init() with wrong sync key captures vaultLocked + exact vaultMeta
  const newMacLocked = new TeaHouseEngine({
    transport: makeHttpTransport(port, macNewUnbound.token),
    deviceId: macNewUnbound.device.id,
    accountId: "default",
    pairSecret: generateTeaVaultSyncKey(),
  });
  await assert.rejects(() => newMacLocked.init(), /密钥库/);
  const lockedSnap = newMacLocked.getSnapshot();
  assert.equal(lockedSnap.vaultLocked, true);
  assert.deepEqual(lockedSnap.vaultMeta, {
    hasSocialData: false,
    peerCount: 0,
    roomCount: 0,
    groupCount: 0,
    messageCount: 0,
    boundDeviceNames: ["我的 Mac 2", "我的 iPhone"],
  });

  // 3. Add a real friend (Bob), exchange 2 DM messages, and create 1 group + 1 group message
  const bob = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobDev.token),
    deviceId: bobDev.device.id,
    accountId: "bob",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Bob",
  });
  const bobId = await bob.init();
  const inv = await aliceOld.createInvite("dm");
  const accepted = await bob.acceptInvite(inv.url);
  await aliceOld.syncAll();

  const dmSecret = "TOP_SECRET_DM_PAYLOAD_XYZ_991";
  await aliceOld.sendMessage(accepted.room.id, dmSecret);
  await bob.sendMessage(accepted.room.id, "BOB_REPLY_SECRET_882");

  const grp = await aliceOld.createGroup("架构评审群", [bobId.identityId]);
  await aliceOld.sendMessage(grp.id, "GROUP_SECRET_MESSAGE_773");

  const populatedRes = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=default`, {
    headers: { authorization: `Bearer ${macNewUnbound.token}` },
  });
  assert.equal(populatedRes.status, 200);
  const populatedRaw = await populatedRes.text();
  const populated = JSON.parse(populatedRaw) as TeaVaultGetResponse;
  assert.equal(populated.hasSocialData, true);
  assert.equal(populated.peerCount, 1);
  assert.equal(populated.roomCount, 2); // 1 DM + 1 Group
  assert.equal(populated.groupCount, 1);
  assert.equal(populated.messageCount, 3);
  assert.deepEqual(populated.boundDeviceNames, ["我的 Mac 2", "我的 iPhone"]);
  // Zero plaintext message leakage in vault endpoint
  assert.equal(populatedRaw.includes(dmSecret), false);
  assert.equal(populatedRaw.includes("BOB_REPLY_SECRET_882"), false);
  assert.equal(populatedRaw.includes("GROUP_SECRET_MESSAGE_773"), false);
});

test("POST /v1/tea/identity/reset enforces strict auth, confirmReset:true, cross-account isolation, atomic cleanup, WS broadcast & full re-init flow", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-identity-reset-"));
  const dbPath = path.join(tmpDir, "relay.db");
  const adminToken = "admin-reset-security-token";
  const relay = new Relay({
    dbPath,
    adminToken,
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const hostDev = relay.store.createDevice({ kind: "host", name: "Build Host" });
  const aliceOldDev = relay.store.createDevice({ kind: "viewer", name: "我的 Mac 2" });
  const aliceNewDev = relay.store.createDevice({ kind: "viewer", name: "我的新 Mac" });
  const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });
  const carolDev = relay.store.createDevice({ kind: "viewer", name: "Carol Mac" });

  // Seed Alice ("default") + Bob ("bob") + Carol ("carol") with peers, DM, group, messages, invites, consults
  const aliceOld = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceOldDev.token),
    deviceId: aliceOldDev.device.id,
    accountId: "default",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "旧 Alice",
  });
  const bob = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobDev.token),
    deviceId: bobDev.device.id,
    accountId: "bob",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Bob",
  });
  const carol = new TeaHouseEngine({
    transport: makeHttpTransport(port, carolDev.token),
    deviceId: carolDev.device.id,
    accountId: "carol",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Carol",
  });
  const [aliceOldId, bobId, carolId] = await Promise.all([aliceOld.init(), bob.init(), carol.init()]);

  // Alice <-> Bob DM + message + Alice solo group + message + dangling invite + consult
  const abInv = await aliceOld.createInvite("dm");
  const abAccepted = await bob.acceptInvite(abInv.url);
  await aliceOld.syncAll();
  await aliceOld.sendMessage(abAccepted.room.id, "Alice->Bob before reset");
  const aliceSoloGrp = await aliceOld.createGroup("Alice 独享群", []);
  await aliceOld.sendMessage(aliceSoloGrp.id, "Alice solo group msg");
  await aliceOld.createInvite("dm"); // unconsumed invite
  relay.tea.createPeerConsult({
    requesterIdentityId: aliceOldId.identityId,
    targetIdentityId: bobId.identityId,
    question: "重置前请教记录",
  });

  // Independent Bob <-> Carol DM + message (MUST remain 100% intact after Alice resets!)
  const bcInv = await bob.createInvite("dm");
  const bcAccepted = await carol.acceptInvite(bcInv.url);
  await bob.syncAll();
  await bob.sendMessage(bcAccepted.room.id, "Bob->Carol must survive Alice reset");

  // --- Security Gate 1: Unauthenticated / Host / Admin MUST be rejected (401) ---
  const noAuthRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmReset: true }),
  });
  assert.equal(noAuthRes.status, 401);

  const hostRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${hostDev.token}` },
    body: JSON.stringify({ confirmReset: true }),
  });
  assert.equal(hostRes.status, 401);

  const adminRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ confirmReset: true }),
  });
  assert.equal(adminRes.status, 401);

  // --- Security Gate 2: Missing or non-boolean-true confirmReset MUST be rejected (400) ---
  for (const badBody of [{}, { confirmReset: false }, { confirmReset: "true" }, { confirmReset: 1 }]) {
    const badRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceNewDev.token}` },
      body: JSON.stringify(badBody),
    });
    assert.equal(badRes.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}`);
    const errJson = (await badRes.json()) as { error?: { code?: string } };
    assert.equal(errJson.error?.code, "confirm_reset_required");
  }

  // --- Security Gate 3: Cross-account attacker (Bob bound to "bob") attempting to reset "default" -> 403 ---
  const crossRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bobDev.token}` },
    body: JSON.stringify({ accountId: "default", confirmReset: true }),
  });
  assert.equal(crossRes.status, 403);
  const crossErr = (await crossRes.json()) as { error?: { code?: string } };
  assert.equal(crossErr.error?.code, "vault_account_mismatch");

  // Confirm Alice's data is still completely untouched after all failed attacks
  const stillThere = relay.tea.getVault(aliceNewDev.device.id, "default");
  assert.ok(stillThere.vault);
  assert.equal(stillThere.hasSocialData, true);

  // Connect WS observers on Alice's old device and Carol's unrelated device
  const aliceOldWs = await openViewerWs(port, aliceOldDev.token);
  const carolWs = await openViewerWs(port, carolDev.token);
  t.after(() => {
    aliceOldWs.close();
    carolWs.close();
  });

  // --- Happy Path: Alice's new unbound Mac calls resetAndReinitialize() ---
  const freshSyncKey = generateTeaVaultSyncKey();
  const aliceNew = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceNewDev.token),
    deviceId: aliceNewDev.device.id,
    accountId: "default",
    pairSecret: freshSyncKey,
    displayName: "新 Alice",
  });

  // First verify init() locks on old vault and exposes exact metadata
  await assert.rejects(() => aliceNew.init(), /密钥库/);
  assert.equal(aliceNew.getSnapshot().vaultLocked, true);
  assert.equal(aliceNew.getSnapshot().vaultMeta?.hasSocialData, true);
  assert.deepEqual(aliceNew.getSnapshot().vaultMeta?.boundDeviceNames, ["我的 Mac 2"]);

  // Now perform atomic reset + client-side fresh E2EE key generation + vault upload
  const newAliceId = await aliceNew.resetAndReinitialize({ newPairSecret: freshSyncKey });
  assert.notEqual(newAliceId.identityId, aliceOldId.identityId, "Must generate brand-new Ed25519+X25519 identity");
  assert.equal(aliceNew.getSnapshot().ready, true);
  assert.equal(aliceNew.getSnapshot().vaultLocked, false);
  assert.equal(aliceNew.getSnapshot().peers.length, 0);
  assert.equal(aliceNew.getSnapshot().rooms.length, 0);

  // Verify WS broadcast: Alice's old device received `identity_reset`, Carol did NOT
  const resetFrame = await waitForFrame(
    aliceOldWs.frames,
    (f) => f.type === "tea_event" && f.event.kind === "identity_reset",
  );
  assert.equal(resetFrame.type, "tea_event");
  if (resetFrame.type === "tea_event" && resetFrame.event.kind === "identity_reset") {
    assert.equal(resetFrame.event.accountId, "default");
    assert.equal(resetFrame.event.byDeviceId, aliceNewDev.device.id);
  }
  await new Promise((r) => setTimeout(r, 80));
  const carolGotReset = carolWs.frames.some(
    (f) => f.type === "tea_event" && f.event.kind === "identity_reset",
  );
  assert.equal(carolGotReset, false, "Unrelated account Carol MUST NOT receive Alice's identity_reset event");

  // Direct SQLite audit: zero orphan rows for old Alice identity; zero plaintext private/sync keys; Bob<->Carol intact!
  const auditDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => auditDb.close());

  const oldIdLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_identities WHERE identity_id = ?")
    .get(aliceOldId.identityId) as { cnt: number };
  assert.equal(oldIdLeft.cnt, 0);

  const oldBindingsLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_device_bindings WHERE identity_id = ? OR device_id = ?")
    .get(aliceOldId.identityId, aliceOldDev.device.id) as { cnt: number };
  assert.equal(oldBindingsLeft.cnt, 0);

  const oldPeersLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_peers WHERE owner_identity_id = ? OR peer_identity_id = ?")
    .get(aliceOldId.identityId, aliceOldId.identityId) as { cnt: number };
  assert.equal(oldPeersLeft.cnt, 0);

  const oldRoomsLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_rooms WHERE id IN (?, ?)")
    .get(abAccepted.room.id, aliceSoloGrp.id) as { cnt: number };
  assert.equal(oldRoomsLeft.cnt, 0);

  const oldMembersLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_room_members WHERE identity_id = ?")
    .get(aliceOldId.identityId) as { cnt: number };
  assert.equal(oldMembersLeft.cnt, 0);

  const oldMessagesLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_messages WHERE sender_identity_id = ? OR room_id IN (?, ?)")
    .get(aliceOldId.identityId, abAccepted.room.id, aliceSoloGrp.id) as { cnt: number };
  assert.equal(oldMessagesLeft.cnt, 0);

  const oldInvitesLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_invites WHERE creator_identity_id = ?")
    .get(aliceOldId.identityId) as { cnt: number };
  assert.equal(oldInvitesLeft.cnt, 0);

  const oldConsultsLeft = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_consults WHERE requester_identity_id = ? OR target_identity_id = ?")
    .get(aliceOldId.identityId, aliceOldId.identityId) as { cnt: number };
  assert.equal(oldConsultsLeft.cnt, 0);

  // Verify Bob <-> Carol data is 100% preserved
  const bcStill = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_messages WHERE room_id = ?")
    .get(bcAccepted.room.id) as { cnt: number };
  assert.equal(bcStill.cnt, 1);
  assert.ok(relay.tea.getIdentityById(bobId.identityId));
  assert.ok(relay.tea.getIdentityById(carolId.identityId));

  // Verify newly uploaded vault is client-encrypted (zero plaintext sync key or private key in SQLite)
  const newVaultRow = auditDb
    .prepare("SELECT * FROM tea_device_vault WHERE account_id = 'default'")
    .get() as Record<string, unknown>;
  assert.ok(newVaultRow);
  assert.equal(newVaultRow.identity_id, newAliceId.identityId);
  const serializedVault = JSON.stringify(newVaultRow);
  assert.equal(serializedVault.includes(freshSyncKey), false);
  assert.equal(serializedVault.includes(aliceNew.getIdentityKeys()!.signPrivateKey), false);
  assert.equal(serializedVault.includes(aliceNew.getIdentityKeys()!.dhPrivateKey), false);

  // Verify new vault metadata now reports "我的新 Mac" and empty social data
  const afterVault = relay.tea.getVault(aliceNewDev.device.id, "default");
  assert.equal(afterVault.hasSocialData, false);
  assert.equal(afterVault.peerCount, 0);
  assert.equal(afterVault.roomCount, 0);
  assert.equal(afterVault.messageCount, 0);
  assert.deepEqual(afterVault.boundDeviceNames, ["我的新 Mac"]);

  // Immediately create a real invite link with the fresh identity, accept on Carol, and verify E2EE chat works!
  const freshInv = await aliceNew.createInvite("dm");
  const carolJoin = await carol.acceptInvite(freshInv.url);
  await aliceNew.syncAll();
  const sent = await aliceNew.sendMessage(carolJoin.room.id, "一键重建后第一条加密消息");
  assert.equal(sent.verified, true);
  await carol.syncAll();
  const carolReceived = (carol.getSnapshot().messagesByRoom[carolJoin.room.id] ?? []).find(
    (m) => m.msgId === sent.msgId,
  );
  assert.ok(carolReceived && carolReceived.verified && carolReceived.text === "一键重建后第一条加密消息");

  // Distributed race regression: sibling receiving `identity_reset` MUST NOT race to upload a competing vault;
  // it transitions to vaultLocked and waits for `vault_updated` from the initiating device.
  const handledReset = await aliceOld.handleServerFrame({
    type: "tea_event",
    event: {
      kind: "identity_reset",
      accountId: "default",
      byDeviceId: aliceNewDev.device.id,
      resetAt: Date.now(),
    },
  });
  assert.equal(handledReset, true);
  assert.equal(aliceOld.getSnapshot().ready, false);
  assert.equal(aliceOld.getSnapshot().vaultLocked, true);
  assert.equal(aliceOld.getSnapshot().identity, null);
  // After receiving `vault_updated`, sibling refreshes vaultMeta against the new vault without overwriting it
  const handledVaultUpdated = await aliceOld.handleServerFrame({
    type: "tea_event",
    event: {
      kind: "vault_updated",
      accountId: "default",
      identityId: newAliceId.identityId,
      version: 1,
      byDeviceId: aliceNewDev.device.id,
    },
  });
  assert.equal(handledVaultUpdated, true);
  // Wait for async init() triggered by vault_updated to finish PBKDF2 vault open & settle initializing=false
  for (let i = 0; i < 120; i += 1) {
    const snap = aliceOld.getSnapshot();
    if (!snap.initializing && snap.vaultMeta?.boundDeviceNames.includes("我的新 Mac")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(aliceOld.getSnapshot().vaultLocked, true);
  assert.deepEqual(aliceOld.getSnapshot().vaultMeta?.boundDeviceNames, ["我的新 Mac"]);
  // Initiator's vault on Relay remains completely intact (zero 409 overwrite)
  assert.equal(relay.tea.getVault(aliceNewDev.device.id, "default").identity?.identityId, newAliceId.identityId);
});

test("[P2-1 & P1-1] 3-person group survives 1 member reset without peer_removed wipe, destroyed empty group cleans orphan invites, and failed reset preserves pairSecret", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-group-survive-"));
  const dbPath = path.join(tmpDir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-p2-group-survive",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const aliceDev = relay.store.createDevice({ kind: "viewer", name: "Alice Mac" });
  const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });
  const carolDev = relay.store.createDevice({ kind: "viewer", name: "Carol Mac" });

  const aliceSyncKey = generateTeaVaultSyncKey();
  const alice = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceDev.token),
    deviceId: aliceDev.device.id,
    accountId: "alice",
    pairSecret: aliceSyncKey,
    displayName: "Alice",
  });
  const bob = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobDev.token),
    deviceId: bobDev.device.id,
    accountId: "bob",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Bob",
  });
  const carol = new TeaHouseEngine({
    transport: makeHttpTransport(port, carolDev.token),
    deviceId: carolDev.device.id,
    accountId: "carol",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Carol",
  });
  const [, bobId, carolId] = await Promise.all([alice.init(), bob.init(), carol.init()]);

  // 1. Create a 3-person shared group (Alice + Bob + Carol) and exchange messages
  const sharedGrp = await alice.createGroup("三人存活研发群", [bobId.identityId, carolId.identityId]);
  await Promise.all([bob.syncAll(), carol.syncAll()]);
  await alice.sendMessage(sharedGrp.id, "Alice 的历史消息");
  const bobMsg = await bob.sendMessage(sharedGrp.id, "Bob 必须保留的群消息");
  const carolMsg = await carol.sendMessage(sharedGrp.id, "Carol 必须保留的群消息");
  await Promise.all([bob.syncAll(), carol.syncAll()]);

  // 2. Create a 2-person group (Alice + Bob), Bob creates an unconsumed group invite, then Bob leaves so Alice is the sole remaining member
  const orphanGrp = await alice.createGroup("即将变空的群", [bobId.identityId]);
  await bob.syncAll();
  await bob.createInvite("group", orphanGrp.id);
  await bob.leaveRoom(orphanGrp.id);

  // 3. Connect real WS listeners for Bob and Carol
  const bobWs = await openViewerWs(port, bobDev.token);
  const carolWs = await openViewerWs(port, carolDev.token);
  t.after(() => {
    bobWs.close();
    carolWs.close();
  });

  // 4. [P1-1] Verify failed resetAndReinitialize on engine preserves original pairSecret & does not call onResetConfirmed
  let confirmedCalled = false;
  const failingEngine = new TeaHouseEngine({
    transport: {
      async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
        if (reqPath === "/v1/tea/identity/reset") {
          throw Object.assign(new Error("Simulated 500"), { status: 500 });
        }
        return makeHttpTransport(port, aliceDev.token).request<T>(reqPath, opts);
      },
    },
    deviceId: aliceDev.device.id,
    accountId: "alice",
    pairSecret: aliceSyncKey,
    displayName: "Alice",
  });
  await failingEngine.init();
  await assert.rejects(
    () =>
      failingEngine.resetAndReinitialize({
        newPairSecret: generateTeaVaultSyncKey(),
        onResetConfirmed: () => {
          confirmedCalled = true;
        },
      }),
    /Simulated 500/,
  );
  assert.equal(confirmedCalled, false, "onResetConfirmed MUST NOT fire when reset fails");
  // Original pairSecret must still open Alice's cloud vault on a subsequent re-init
  const reopened = await failingEngine.init();
  assert.equal(reopened.identityId, alice.getSnapshot().identity?.identityId);

  // 5. Alice resets her identity cleanly
  await alice.resetAndReinitialize({ newPairSecret: generateTeaVaultSyncKey() });

  // Wait for Bob & Carol to receive tea_room_update(member_left) for sharedGrp
  await waitForFrame(
    bobWs.frames,
    (f) => f.type === "tea_room_update" && f.roomId === sharedGrp.id && f.reason === "member_left",
  );
  await waitForFrame(
    carolWs.frames,
    (f) => f.type === "tea_room_update" && f.roomId === sharedGrp.id && f.reason === "member_left",
  );
  await new Promise((r) => setTimeout(r, 80));

  // Assert ZERO `peer_removed` frames ever carry the surviving group roomId!
  for (const [label, frames] of [["Bob", bobWs.frames], ["Carol", carolWs.frames]] as const) {
    const badGroupPeerRemoved = frames.find(
      (f) => f.type === "tea_event" && f.event.kind === "peer_removed" && f.event.roomId === sharedGrp.id,
    );
    assert.equal(
      badGroupPeerRemoved,
      undefined,
      `${label} must NEVER receive peer_removed with surviving group roomId ${sharedGrp.id}`,
    );
  }

  // Feed EVERY received tea frame into Bob & Carol engines and verify surviving group & messages are 100% intact!
  for (const f of bobWs.frames) {
    if (f.type === "tea_message" || f.type === "tea_room_update" || f.type === "tea_event") {
      await bob.handleServerFrame(f);
    }
  }
  for (const f of carolWs.frames) {
    if (f.type === "tea_message" || f.type === "tea_room_update" || f.type === "tea_event") {
      await carol.handleServerFrame(f);
    }
  }

  assert.ok(bob.getSnapshot().rooms.some((r) => r.id === sharedGrp.id), "Bob must remain in surviving group");
  assert.ok(carol.getSnapshot().rooms.some((r) => r.id === sharedGrp.id), "Carol must remain in surviving group");
  assert.ok(
    (bob.getSnapshot().messagesByRoom[sharedGrp.id] ?? []).some((m) => m.msgId === bobMsg.msgId && m.verified),
    "Bob's local group history must stay intact",
  );
  assert.ok(
    (carol.getSnapshot().messagesByRoom[sharedGrp.id] ?? []).some((m) => m.msgId === carolMsg.msgId && m.verified),
    "Carol's local group history must stay intact",
  );

  // Bob and Carol can immediately continue chatting in the surviving group with rotated sender keys
  const postResetGrpMsg = await bob.sendMessage(sharedGrp.id, "Alice 重置后 Bob 与 Carol 继续群聊");
  await carol.syncAll();
  const carolGotPost = (carol.getSnapshot().messagesByRoom[sharedGrp.id] ?? []).find(
    (m) => m.msgId === postResetGrpMsg.msgId,
  );
  assert.ok(carolGotPost && carolGotPost.verified && carolGotPost.text === "Alice 重置后 Bob 与 Carol 继续群聊");

  // Direct SQLite audit: destroyed empty group MUST have ZERO orphan tea_invites left behind!
  const auditDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => auditDb.close());
  const orphanInvites = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_invites WHERE room_id = ?")
    .get(orphanGrp.id) as { cnt: number };
  assert.equal(orphanInvites.cnt, 0, "Destroying empty group must delete ALL tea_invites for that room_id (even created by ex-members)");
  const orphanRoom = auditDb.prepare("SELECT COUNT(*) AS cnt FROM tea_rooms WHERE id = ?").get(orphanGrp.id) as { cnt: number };
  assert.equal(orphanRoom.cnt, 0);
});
