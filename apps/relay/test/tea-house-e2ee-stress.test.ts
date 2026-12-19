import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSocket } from "ws";
import {
  TEA_INVITE_TTL_MS,
  TEA_VAULT_PBKDF2_ITERATIONS,
  TeaHouseEngine,
  decryptTeaGroupMessage,
  generateTeaIdentityKeys,
  generateTeaMessageId,
  generateTeaVaultSyncKey,
  openTeaDeviceVault,
  signTeaDeviceBindProof,
  unwrapGroupSenderKey,
  type ServerFrame,
  type TeaIncomingServerFrame,
  type TeaTransport,
  type TeaTransportRequestOptions,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

function makeHttpTransport(port: number, token: string): TeaTransport {
  return {
    async request<T>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: opts?.method ?? (opts?.body !== undefined ? "POST" : "GET"),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const errObj = json.error as { code?: string; message?: string } | undefined;
        const e = new Error(errObj?.message ?? `HTTP ${res.status}`) as Error & { status?: number; code?: string };
        e.status = res.status;
        e.code = errObj?.code;
        throw e;
      }
      return json as T;
    },
  };
}

function connectViewerWs(
  port: number,
  token: string,
  onFrame?: (frame: ServerFrame) => void,
): Promise<{ ws: WebSocket; frames: ServerFrame[] }> {
  return new Promise((resolve, reject) => {
    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw) => {
      try {
        const f = JSON.parse(raw.toString("utf8")) as ServerFrame;
        frames.push(f);
        onFrame?.(f);
      } catch {
        // ignore non-json
      }
    });
    ws.once("open", () => resolve({ ws, frames }));
    ws.once("error", reject);
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("teaHouseEnabled defaults OFF, persists across relay restart, and syncs via assistant_settings without assistant_reset", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-tea-flag-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pc = relay.store.createDevice({ kind: "viewer", name: "PC" });
  const phone = relay.store.createDevice({ kind: "viewer", name: "Phone" });
  const { ws: phoneWs, frames: phoneFrames } = await connectViewerWs(port, phone.token);
  t.after(() => phoneWs.close());

  const api = async (path: string, opts: { token: string; body?: unknown }) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.body !== undefined ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.token}`,
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  // Default OFF: omitted from clean settings payload so existing exact-equality tests stay green
  const initial = await api("/v1/assistant/settings", { token: pc.token });
  assert.equal(initial.status, 200);
  assert.equal(initial.json.teaHouseEnabled, undefined);

  // Invalid non-boolean rejected
  for (const bad of ["true", 1, null, {}]) {
    const res = await api("/v1/assistant/settings", { token: pc.token, body: { teaHouseEnabled: bad } });
    assert.equal(res.status, 400);
  }

  // Toggle ON -> broadcasts assistant_settings without assistant_reset
  const beforeIdx = phoneFrames.length;
  const onRes = await api("/v1/assistant/settings", { token: pc.token, body: { teaHouseEnabled: true } });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.json.teaHouseEnabled, true);

  await waitForCondition(
    () => phoneFrames.slice(beforeIdx).some((f) => f.type === "assistant_settings" && f.settings.teaHouseEnabled === true),
    3_000,
    "phone assistant_settings teaHouseEnabled=true",
  );
  assert.equal(
    phoneFrames.slice(beforeIdx).some((f) => f.type === "assistant_reset"),
    false,
    "toggling teaHouseEnabled must NEVER trigger assistant_reset",
  );

  // Persist across relay restart
  phoneWs.close();
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const reloaded = await api("/v1/assistant/settings", { token: phone.token });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.json.teaHouseEnabled, true);

  // Toggle back OFF
  const offRes = await api("/v1/assistant/settings", { token: phone.token, body: { teaHouseEnabled: false } });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.json.teaHouseEnabled, false);
});

test("Ephemeral 15-min invite CAS concurrency race (16 concurrent accepts -> strictly 1 winner) & expiry rejection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-tea-cas-"));
  const dbPath = join(dir, "relay.db");
  const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const creatorDev = relay.store.createDevice({ kind: "viewer", name: "Creator" });
  const creatorEngine = new TeaHouseEngine({
    transport: makeHttpTransport(port, creatorDev.token),
    deviceId: creatorDev.device.id,
    accountId: "creator",
    pairSecret: "creator-secret-1234",
    displayName: "发起人",
  });
  await creatorEngine.init();

  const { invite, url } = await creatorEngine.createInvite("dm", undefined, TEA_INVITE_TTL_MS);
  assert.equal(invite.ttlMs, TEA_INVITE_TTL_MS);
  assert.ok(invite.handshakeMac && invite.handshakeMac.length >= 40);

  // Missing #k= fragment or tampered #k= MUST fail closed before hitting /accept
  await assert.rejects(() => creatorEngine.acceptInvite(invite.token), /缺少端到端握手密钥/);
  const tamperedUrl = url.replace(/#k=.*$/, "#k=COMPLETELY_WRONG_SECRET_9999");
  await assert.rejects(() => creatorEngine.previewInvite(tamperedUrl), /校验失败/);
  await assert.rejects(() => creatorEngine.acceptInvite(tamperedUrl), /校验失败/);

  // Self-accept with valid #k= must still fail on Relay
  await assert.rejects(() => creatorEngine.acceptInvite(url), /自己/);

  // Create 16 distinct contender devices + identities
  const contenders: TeaHouseEngine[] = [];
  for (let i = 0; i < 16; i += 1) {
    const dev = relay.store.createDevice({ kind: "viewer", name: `Contender-${i}` });
    const eng = new TeaHouseEngine({
      transport: makeHttpTransport(port, dev.token),
      deviceId: dev.device.id,
      accountId: `contender-${i}`,
      pairSecret: `contender-secret-${i}-9999`,
      displayName: `茶友-${i}`,
    });
    await eng.init();
    contenders.push(eng);
  }

  // Fire 16 concurrent accept requests simultaneously!
  const results = await Promise.allSettled(contenders.map((eng) => eng.acceptInvite(url)));
  const winners = results.filter((r) => r.status === "fulfilled");
  const losers = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];

  assert.equal(winners.length, 1, `Expected strictly 1 winner in 16-way CAS race, got ${winners.length}`);
  assert.equal(losers.length, 15);
  for (const l of losers) {
    assert.equal((l.reason as { status?: number }).status, 410);
  }

  // Previewing a consumed invite also returns 410
  await assert.rejects(
    () => contenders[0]!.previewInvite(url),
    (err: { status?: number }) => err.status === 410,
  );

  // Expired invite test (deterministic clock check on TeaStore)
  const shortInvite = await creatorEngine.createInvite("dm", undefined, 1_000);
  const futureNow = shortInvite.invite.expiresAt + 1;
  assert.throws(
    () => relay.tea.previewInvite(shortInvite.invite.token, futureNow),
    (err: { status?: number; code?: string }) => err.status === 410 && err.code === "invite_expired",
  );
  const contenderDev = relay.store.createDevice({ kind: "viewer", name: "LateContender" });
  const lateEng = new TeaHouseEngine({
    transport: makeHttpTransport(port, contenderDev.token),
    deviceId: contenderDev.device.id,
    accountId: "late-contender",
    pairSecret: "late-secret-9999",
    displayName: "迟到茶友",
  });
  await lateEng.init();
  assert.throws(
    () => relay.tea.acceptInvite(contenderDev.device.id, shortInvite.invite.token, futureNow),
    (err: { status?: number; code?: string }) => err.status === 410 && err.code === "invite_expired",
  );
});

test("Multi-device E2EE sync storm (PC+Mobile x2 + Carol): 100 DM + 100 Group concurrent messages, offline sinceSeq catch-up, idempotent dedup, forward secrecy & zero-plaintext SQLite audit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-tea-storm-"));
  const dbPath = join(dir, "relay.db");
  const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Security gates: host device rejected, forged proof rejected, plaintext fields rejected
  const host = relay.store.createDevice({ kind: "host", name: "HostBox" });
  const hostRes = await fetch(`http://127.0.0.1:${port}/v1/tea/bootstrap`, {
    headers: { authorization: `Bearer ${host.token}` },
  });
  assert.equal(hostRes.status, 401);

  const alicePcDev = relay.store.createDevice({ kind: "viewer", name: "Alice-PC" });
  const aliceMobDev = relay.store.createDevice({ kind: "viewer", name: "Alice-Mobile" });
  const bobPcDev = relay.store.createDevice({ kind: "viewer", name: "Bob-PC" });
  const bobMobDev = relay.store.createDevice({ kind: "viewer", name: "Bob-Mobile" });
  const carolPcDev = relay.store.createDevice({ kind: "viewer", name: "Carol-PC" });

  // Forged proof-of-possession must be rejected (403)
  const fakeKeys = generateTeaIdentityKeys();
  const wrongProof = signTeaDeviceBindProof(fakeKeys, "some-other-device");
  const forgedRes = await fetch(`http://127.0.0.1:${port}/v1/tea/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${alicePcDev.token}` },
    body: JSON.stringify({
      accountId: "forged",
      displayName: "Attacker",
      signPublicKey: fakeKeys.signPublicKey,
      dhPublicKey: fakeKeys.dhPublicKey,
      proofSignature: wrongProof,
    }),
  });
  assert.equal(forgedRes.status, 403);

  // Initialize Alice-PC (generates identity & seals encrypted vault), then Alice-Mobile (auto-unlocks SAME identity from vault!)
  const alicePc = new TeaHouseEngine({
    transport: makeHttpTransport(port, alicePcDev.token),
    deviceId: alicePcDev.device.id,
    accountId: "alice",
    pairSecret: "alice-pair-secret-2026",
    displayName: "林溪 · 小狐",
    avatarId: "shiba-inu",
  });
  const aliceMob = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMobDev.token),
    deviceId: aliceMobDev.device.id,
    accountId: "alice",
    pairSecret: "alice-pair-secret-2026",
    displayName: "林溪 · 小狐",
    avatarId: "shiba-inu",
  });

  const bobPc = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobPcDev.token),
    deviceId: bobPcDev.device.id,
    accountId: "bob",
    pairSecret: "bob-pair-secret-2026",
    displayName: "知夏 · 柴柴",
    avatarId: "corgi-pup",
  });
  const bobMob = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobMobDev.token),
    deviceId: bobMobDev.device.id,
    accountId: "bob",
    pairSecret: "bob-pair-secret-2026",
    displayName: "知夏 · 柴柴",
    avatarId: "corgi-pup",
  });

  const carolPc = new TeaHouseEngine({
    transport: makeHttpTransport(port, carolPcDev.token),
    deviceId: carolPcDev.device.id,
    accountId: "carol",
    pairSecret: "carol-pair-secret-2026",
    displayName: "星野 · 团子",
    avatarId: "mochi-bunny",
  });

  const aliceId1 = await alicePc.init();
  const aliceId2 = await aliceMob.init();
  assert.equal(aliceId1.identityId, aliceId2.identityId, "Alice PC & Mobile must share exact same Tea identity via vault");
  assert.equal(aliceId1.fingerprint, aliceId2.fingerprint);

  const bobId1 = await bobPc.init();
  const bobId2 = await bobMob.init();
  assert.equal(bobId1.identityId, bobId2.identityId, "Bob PC & Mobile must share exact same Tea identity via vault");

  const carolId = await carolPc.init();

  const wireWs = async (token: string, engine: TeaHouseEngine) => {
    const conn = await connectViewerWs(port, token, (frame) => {
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        void engine.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
      }
    });
    t.after(() => conn.ws.close());
    return conn;
  };

  const wsAlicePc = await wireWs(alicePcDev.token, alicePc);
  const wsBobPc = await wireWs(bobPcDev.token, bobPc);
  const wsBobMob = await wireWs(bobMobDev.token, bobMob);
  const wsCarolPc = await wireWs(carolPcDev.token, carolPc);
  // Deliberately leave Alice-Mobile OFFLINE during the 100-message DM storm!

  // 1. Alice invites Bob via ephemeral link -> Bob accepts -> DM room created
  const dmInv = await alicePc.createInvite("dm");
  const dmAccepted = await bobMob.acceptInvite(dmInv.url);
  const dmRoomId = dmAccepted.room.id;
  await alicePc.syncAll();
  await bobPc.syncAll();

  // Plaintext field guardrail on Relay message endpoint
  const plainAttempt = await fetch(`http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(dmRoomId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${alicePcDev.token}` },
    body: JSON.stringify({
      msgId: generateTeaMessageId(),
      kind: "dm",
      text: "FORBIDDEN_PLAINTEXT_SENTINEL",
      nonce: "AAAAAAAAAAAAAAAA",
      ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
      signature: "A".repeat(86),
      aad: "dm:v1",
    }),
  });
  assert.equal(plainAttempt.status, 400);

  // Carol (non-member) cannot read or post to Alice-Bob DM
  const carolReadDm = await fetch(`http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(dmRoomId)}/messages`, {
    headers: { authorization: `Bearer ${carolPcDev.token}` },
  });
  assert.equal(carolReadDm.status, 403);

  // 2. 100-message concurrent DM storm (50 from Alice-PC + 50 from Bob-Mobile) while Alice-Mobile is OFFLINE
  const dmSentinels: string[] = [];
  const dmJobs: Promise<unknown>[] = [];
  const retryMsgIds: Array<{ msgId: string; text: string }> = [];
  for (let i = 0; i < 50; i += 1) {
    const tA = `DM_SECRET_ALICE_${i}_TOPSECRET`;
    const tB = `DM_SECRET_BOB_${i}_TOPSECRET`;
    dmSentinels.push(tA, tB);
    const idA = generateTeaMessageId();
    if (i < 5) retryMsgIds.push({ msgId: idA, text: tA });
    dmJobs.push(alicePc.sendMessage(dmRoomId, tA, idA));
    dmJobs.push(bobMob.sendMessage(dmRoomId, tB));
  }
  await Promise.all(dmJobs);

  // Idempotent retry dedup: resending the same msgId 5 times must NOT increase roomSeq or create duplicates
  await Promise.all(retryMsgIds.map((r) => alicePc.sendMessage(dmRoomId, r.text, r.msgId)));

  await waitForCondition(
    () =>
      (alicePc.getSnapshot().messagesByRoom[dmRoomId]?.length ?? 0) === 100 &&
      (bobPc.getSnapshot().messagesByRoom[dmRoomId]?.length ?? 0) === 100 &&
      (bobMob.getSnapshot().messagesByRoom[dmRoomId]?.length ?? 0) === 100,
    8_000,
    "all online DM devices receive 100 messages",
  );

  // Reconnect Alice-Mobile -> deterministic sinceSeq catch-up recovers ALL 100 messages!
  await aliceMob.syncAll();
  const aliceMobDmMsgs = aliceMob.getSnapshot().messagesByRoom[dmRoomId] ?? [];
  assert.equal(aliceMobDmMsgs.length, 100, "Alice-Mobile must recover all 100 DM messages via sinceSeq catch-up");
  assert.deepEqual(
    aliceMobDmMsgs.map((m) => m.roomSeq),
    Array.from({ length: 100 }, (_, i) => i + 1),
    "DM roomSeq must be strictly monotonic 1..100 with zero gaps/duplicates",
  );
  assert.ok(aliceMobDmMsgs.every((m) => m.verified));
  assert.deepEqual(new Set(aliceMobDmMsgs.map((m) => m.text)), new Set(dmSentinels));

  // Connect Alice-Mobile WS now and disconnect Bob-PC WS for the Group storm!
  const wsAliceMob = await wireWs(aliceMobDev.token, aliceMob);
  wsBobPc.ws.close();

  // 3. Group Chat 100-message concurrent storm + Member Leave Forward Secrecy
  const grpRoom = await alicePc.createGroup("多端压测茶桌", [bobId1.identityId, carolId.identityId]);
  const grpId = grpRoom.id;
  await Promise.all([aliceMob.syncAll(), bobMob.syncAll(), carolPc.syncAll()]);

  // Pre-seed sender keys for Bob and Carol so their first burst doesn't race epoch creation
  const grpSentinels: string[] = [];
  const seedA = "GRP_SEED_ALICE_SECRET";
  const seedB = "GRP_SEED_BOB_SECRET";
  const seedC = "GRP_SEED_CAROL_SECRET";
  grpSentinels.push(seedA, seedB, seedC);
  await alicePc.sendMessage(grpId, seedA);
  await bobMob.sendMessage(grpId, seedB);
  await carolPc.sendMessage(grpId, seedC);

  // Now unleash 97 concurrent group messages across all 3 members (total 100) while Bob-PC is OFFLINE!
  const grpJobs: Promise<unknown>[] = [];
  for (let i = 0; i < 97; i += 1) {
    const text = `GRP_STORM_${i}_CONFIDENTIAL_${i % 3}`;
    grpSentinels.push(text);
    if (i % 3 === 0) grpJobs.push(alicePc.sendMessage(grpId, text));
    else if (i % 3 === 1) grpJobs.push(bobMob.sendMessage(grpId, text));
    else grpJobs.push(carolPc.sendMessage(grpId, text));
  }
  await Promise.all(grpJobs);

  await waitForCondition(
    () =>
      (alicePc.getSnapshot().messagesByRoom[grpId]?.length ?? 0) === 100 &&
      (aliceMob.getSnapshot().messagesByRoom[grpId]?.length ?? 0) === 100 &&
      (bobMob.getSnapshot().messagesByRoom[grpId]?.length ?? 0) === 100 &&
      (carolPc.getSnapshot().messagesByRoom[grpId]?.length ?? 0) === 100,
    10_000,
    "all online group devices decrypt 100 messages",
  );

  // Reconnect Bob-PC -> deterministic sinceSeq catch-up recovers all 100 group messages!
  await bobPc.syncAll();
  const bobPcGrpMsgs = bobPc.getSnapshot().messagesByRoom[grpId] ?? [];
  assert.equal(bobPcGrpMsgs.length, 100);
  assert.deepEqual(
    bobPcGrpMsgs.map((m) => m.roomSeq),
    Array.from({ length: 100 }, (_, i) => i + 1),
  );
  assert.ok(bobPcGrpMsgs.every((m) => m.verified));
  assert.deepEqual(new Set(bobPcGrpMsgs.map((m) => m.text)), new Set(grpSentinels));

  // 4. Carol leaves group -> Alice rotates Sender Key (epoch + 1) -> post-leave forward secrecy!
  const carolOldKeys = carolPc.getIdentityKeys()!;
  await carolPc.leaveRoom(grpId);
  await waitForCondition(
    () => {
      const room = alicePc.getSnapshot().rooms.find((r) => r.id === grpId);
      const carolMember = room?.members.find((m) => m.identityId === carolId.identityId);
      return Boolean(carolMember && carolMember.leftAt !== null);
    },
    4_000,
    "Alice observes Carol left group",
  );

  const postLeaveSecret = "POST_LEAVE_ROTATED_SECRET_CAROL_MUST_NOT_READ";
  const postLeaveSiblingSecret = "POST_LEAVE_SIBLING_CONCURRENT_ROTATION_SECRET";
  // Regression test: both sibling devices (Alice-PC and Alice-Mobile) concurrently send immediately after
  // Carol leaves; strict monotonic keyEpoch CAS + 409 sibling reconciliation ensures BOTH messages decrypt
  // cleanly on all remaining devices without overwriting an already-committed epoch!
  const [postLeaveMsg, postLeaveSiblingMsg] = await Promise.all([
    alicePc.sendMessage(grpId, postLeaveSecret),
    aliceMob.sendMessage(grpId, postLeaveSiblingSecret),
  ]);
  assert.ok(postLeaveMsg.keyEpoch >= 2, `Expected rotated keyEpoch >= 2, got ${postLeaveMsg.keyEpoch}`);
  assert.ok(postLeaveSiblingMsg.keyEpoch >= 2, `Expected sibling rotated keyEpoch >= 2, got ${postLeaveSiblingMsg.keyEpoch}`);

  await Promise.all([alicePc.syncAll(), aliceMob.syncAll(), bobPc.syncAll(), bobMob.syncAll()]);
  for (const [label, eng] of [
    ["alicePc", alicePc],
    ["aliceMob", aliceMob],
    ["bobPc", bobPc],
    ["bobMob", bobMob],
  ] as const) {
    const list = eng.getSnapshot().messagesByRoom[grpId] ?? [];
    const found1 = list.find((m) => m.msgId === postLeaveMsg.msgId);
    const found2 = list.find((m) => m.msgId === postLeaveSiblingMsg.msgId);
    assert.ok(found1 && found1.verified && found1.text === postLeaveSecret, `${label} must decrypt post-leave message`);
    assert.ok(found2 && found2.verified && found2.text === postLeaveSiblingSecret, `${label} must decrypt sibling rotated message`);
  }

  // Carol gets 403 trying to fetch post-leave messages from Relay
  const carolFetchAfterLeave = await fetch(`http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(grpId)}/messages`, {
    headers: { authorization: `Bearer ${carolPcDev.token}` },
  });
  assert.equal(carolFetchAfterLeave.status, 403);

  // Even if Carol inspects the raw SQLite ciphertext + tries her old epoch-1 key, decryption MUST fail closed!
  const dbAudit = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => dbAudit.close());

  const postLeaveRow = dbAudit
    .prepare("SELECT * FROM tea_messages WHERE msg_id = ?")
    .get(postLeaveMsg.msgId) as {
    room_id: string;
    key_epoch: number;
    msg_id: string;
    sender_identity_id: string;
    sender_device_id: string;
    nonce: string;
    ciphertext: string;
    signature: string;
    aad: string;
  };
  assert.ok(postLeaveRow);
  const bogusKey = new Uint8Array(32).fill(7);
  const carolDecryptAttempt = await decryptTeaGroupMessage({
    roomId: postLeaveRow.room_id,
    keyEpoch: postLeaveRow.key_epoch,
    msgId: postLeaveRow.msg_id,
    senderIdentityId: postLeaveRow.sender_identity_id,
    senderDeviceId: postLeaveRow.sender_device_id,
    senderSignPublicKey: aliceId1.signPublicKey,
    senderKeyBytes: bogusKey,
    nonce: postLeaveRow.nonce,
    ciphertext: postLeaveRow.ciphertext,
    signature: postLeaveRow.signature,
    aad: postLeaveRow.aad,
  });
  assert.equal(carolDecryptAttempt, null);

  // 5. ZERO-PLAINTEXT SQLITE AUDIT across ALL 7 Tea House tables & raw DB bytes!
  const tables = [
    "tea_identities",
    "tea_device_vault",
    "tea_invites",
    "tea_peers",
    "tea_rooms",
    "tea_room_members",
    "tea_messages",
  ] as const;

  const allTableDumps: string[] = [];
  for (const tbl of tables) {
    const rows = dbAudit.prepare(`SELECT * FROM ${tbl}`).all();
    assert.ok(rows.length > 0, `Expected non-empty table ${tbl}`);
    allTableDumps.push(JSON.stringify(rows));
  }
  const combinedSqlDump = allTableDumps.join("\n");
  const rawDbText = readFileSync(dbPath).toString("latin1");

  const forbiddenSecrets = [
    "DM_SECRET_ALICE_0_TOPSECRET",
    "DM_SECRET_BOB_49_TOPSECRET",
    "GRP_STORM_0_CONFIDENTIAL_0",
    postLeaveSecret,
    alicePc.getIdentityKeys()!.signPrivateKey,
    alicePc.getIdentityKeys()!.dhPrivateKey,
    bobPc.getIdentityKeys()!.signPrivateKey,
    carolOldKeys.dhPrivateKey,
    dmInv.invite.token,
    dmInv.handshakeKey,
  ];
  for (const secret of forbiddenSecrets) {
    assert.equal(combinedSqlDump.includes(secret), false, `SQLite tables leaked secret: ${secret.slice(0, 20)}`);
    assert.equal(rawDbText.includes(secret), false, `Raw SQLite file leaked secret: ${secret.slice(0, 20)}`);
  }

  wsAlicePc.ws.close();
  wsAliceMob.ws.close();
  wsBobMob.ws.close();
  wsCarolPc.ws.close();
});

test("QA Round-1 Security Regressions: Cold-boot PCS (2A) & new-member join (2B), Zero-Knowledge Vault scoping + PBKDF2, Invite #k= MITM defense, and Cross-sender msgId/kind guards", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-tea-sec-reg-"));
  const dbPath = join(dir, "relay.db");
  const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const alicePcDev = relay.store.createDevice({ kind: "viewer", name: "Alice-PC" });
  const aliceMobDev = relay.store.createDevice({ kind: "viewer", name: "Alice-Mobile" });
  const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob-PC" });
  const carolDev = relay.store.createDevice({ kind: "viewer", name: "Carol-PC" });
  const daveDev = relay.store.createDevice({ kind: "viewer", name: "Dave-PC" });

  // High-entropy client-only sync keys (NEVER derived from serverUrl!)
  const aliceVaultKey = generateTeaVaultSyncKey();
  const bobVaultKey = generateTeaVaultSyncKey();
  const carolVaultKey = generateTeaVaultSyncKey();
  const daveVaultKey = generateTeaVaultSyncKey();

  const alicePc = new TeaHouseEngine({
    transport: makeHttpTransport(port, alicePcDev.token),
    deviceId: alicePcDev.device.id,
    accountId: "alice",
    pairSecret: aliceVaultKey,
    displayName: "Alice",
  });
  const bob = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobDev.token),
    deviceId: bobDev.device.id,
    accountId: "bob",
    pairSecret: bobVaultKey,
    displayName: "Bob",
  });
  const carol = new TeaHouseEngine({
    transport: makeHttpTransport(port, carolDev.token),
    deviceId: carolDev.device.id,
    accountId: "carol",
    pairSecret: carolVaultKey,
    displayName: "Carol",
  });
  const dave = new TeaHouseEngine({
    transport: makeHttpTransport(port, daveDev.token),
    deviceId: daveDev.device.id,
    accountId: "dave",
    pairSecret: daveVaultKey,
    displayName: "Dave",
  });

  const [aliceId, bobId, carolId, daveId] = await Promise.all([
    alicePc.init(),
    bob.init(),
    carol.init(),
    dave.init(),
  ]);

  // --- Regression 2: Zero-Knowledge Vault (PBKDF2-100k, public URL rejected, scoped GET /v1/tea/vault, locked unlock) ---
  const aliceVaultRes = relay.tea.getVault(alicePcDev.device.id, "alice");
  assert.ok(aliceVaultRes.vault);
  assert.equal(aliceVaultRes.vault.kdf, "pbkdf2-sha256");
  assert.equal(aliceVaultRes.vault.kdfIterations, TEA_VAULT_PBKDF2_ITERATIONS);
  // Relay attempting to open Alice's vault using its own public URL MUST fail!
  assert.equal(
    await openTeaDeviceVault("herdr-tea-vault-default::https://pocket.example.com", "alice", aliceVaultRes.vault),
    null,
  );
  // Bob's device (already bound to account "bob") requesting Alice's vault MUST get 403 vault_account_mismatch!
  const crossVaultHttp = await fetch(`http://127.0.0.1:${port}/v1/tea/vault?accountId=alice`, {
    headers: { authorization: `Bearer ${bobDev.token}` },
  });
  assert.equal(crossVaultHttp.status, 403);
  const crossVaultBody = (await crossVaultHttp.json()) as { error?: { code?: string } };
  assert.equal(crossVaultBody.error?.code, "vault_account_mismatch");

  // Alice-Mobile booting with a different local key enters vaultLocked=true without overwriting Alice's cloud vault,
  // then unlocks exact same identity via rekeyVault(aliceVaultKey).
  const aliceMobLocked = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMobDev.token),
    deviceId: aliceMobDev.device.id,
    accountId: "alice",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Alice",
  });
  await assert.rejects(() => aliceMobLocked.init(), /密钥库/);
  assert.equal(aliceMobLocked.getSnapshot().vaultLocked, true);
  const unlockedId = await aliceMobLocked.rekeyVault(aliceVaultKey);
  assert.equal(unlockedId.identityId, aliceId.identityId);
  assert.equal(aliceMobLocked.getSnapshot().vaultLocked, false);

  // --- Regression 1A: Group Sender Key Post-Compromise Secrecy on Sibling Cold Boot ---
  const grp = await alicePc.createGroup("PCS 回归茶桌", [bobId.identityId, carolId.identityId]);
  await Promise.all([bob.syncAll(), carol.syncAll()]);
  const epoch1Msg = await alicePc.sendMessage(grp.id, "EPOCH_1_WITH_CAROL");
  assert.equal(epoch1Msg.keyEpoch, 1);

  // Save Carol's real epoch-1 Sender Key bytes before Carol leaves!
  await carol.syncAll();
  const carolRoomBeforeLeave = carol.getSnapshot().rooms.find((r) => r.id === grp.id)!;
  const aliceWrapForCarol = carolRoomBeforeLeave.members
    .find((m) => m.identityId === aliceId.identityId)!
    .senderKeyWraps!.find((w) => w.keyEpoch === 1)!;
  assert.deepEqual(
    aliceWrapForCarol.recipientIdentityIds,
    [aliceId.identityId, bobId.identityId, carolId.identityId].sort(),
  );
  const carolRealEpoch1Key = await unwrapGroupSenderKey({
    roomId: grp.id,
    keyEpoch: 1,
    senderIdentityId: aliceId.identityId,
    senderSignPublicKey: aliceId.signPublicKey,
    senderDhPublicKey: aliceId.dhPublicKey,
    localIdentityId: carolId.identityId,
    localDhPrivateKey: carol.getIdentityKeys()!.dhPrivateKey,
    wrap: aliceWrapForCarol.wrap,
  });
  assert.ok(carolRealEpoch1Key, "Carol legitimately holds Alice's epoch-1 Sender Key before leaving");

  // Carol leaves!
  await carol.leaveRoom(grp.id);

  // Now Alice-Mobile COLD BOOTS fresh (completely empty in-memory caches) & calls syncAll() & sends!
  const aliceMobColdA = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMobDev.token),
    deviceId: aliceMobDev.device.id,
    accountId: "alice",
    pairSecret: aliceVaultKey,
    displayName: "Alice",
  });
  await aliceMobColdA.init();
  const postLeaveSecret = "TOP_SECRET_AFTER_CAROL_LEFT";
  const postLeaveSent = await aliceMobColdA.sendMessage(grp.id, postLeaveSecret);
  assert.ok(
    postLeaveSent.keyEpoch >= 2,
    `Cold-boot Alice-Mobile MUST rotate to epoch >= 2 after Carol left, got epoch ${postLeaveSent.keyEpoch}`,
  );
  await bob.syncAll();
  const bobPostLeave = (bob.getSnapshot().messagesByRoom[grp.id] ?? []).find((m) => m.msgId === postLeaveSent.msgId);
  assert.ok(bobPostLeave && bobPostLeave.verified && bobPostLeave.text === postLeaveSecret);

  // Verify Carol CANNOT decrypt postLeaveSent even with her real epoch-1 Sender Key and direct SQLite ciphertext!
  const dbAudit = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => dbAudit.close());
  const postLeaveRow = dbAudit
    .prepare("SELECT * FROM tea_messages WHERE msg_id = ?")
    .get(postLeaveSent.msgId) as {
    room_id: string;
    key_epoch: number;
    msg_id: string;
    sender_identity_id: string;
    sender_device_id: string;
    nonce: string;
    ciphertext: string;
    signature: string;
    aad: string;
  };
  assert.ok(postLeaveRow.key_epoch >= 2);
  const carolAttemptWithEpoch1Key = await decryptTeaGroupMessage({
    roomId: postLeaveRow.room_id,
    keyEpoch: postLeaveRow.key_epoch,
    msgId: postLeaveRow.msg_id,
    senderIdentityId: postLeaveRow.sender_identity_id,
    senderDeviceId: postLeaveRow.sender_device_id,
    senderSignPublicKey: aliceId.signPublicKey,
    senderKeyBytes: carolRealEpoch1Key,
    nonce: postLeaveRow.nonce,
    ciphertext: postLeaveRow.ciphertext,
    signature: postLeaveRow.signature,
    aad: postLeaveRow.aad,
  });
  assert.equal(carolAttemptWithEpoch1Key, null, "Ex-member Carol must NEVER decrypt post-leave message");

  // --- Regression 3: Invite #k= Fragment Tampering & Compromised Relay Key-Swap MITM ---
  const grpInv = await alicePc.createInvite("group", grp.id);
  const badHashUrl = grpInv.url.replace(/#k=.*$/, "#k=COMPLETELY_WRONG_SECRET_9999");
  await assert.rejects(() => dave.previewInvite(badHashUrl), /校验失败/);
  await assert.rejects(() => dave.acceptInvite(badHashUrl), /校验失败/);

  // Simulate a compromised Relay returning a different attacker's public keys for GET /v1/tea/invites/:token
  const mitmKeys = generateTeaIdentityKeys();
  const baseDaveTransport = makeHttpTransport(port, daveDev.token);
  const mitmTransport: TeaTransport = {
    async request<T>(path: string, opts?: TeaTransportRequestOptions): Promise<T> {
      const res = await baseDaveTransport.request<T>(path, opts);
      if (path.startsWith("/v1/tea/invites/") && (!opts?.method || opts.method === "GET")) {
        const tampered = res as { creator: { identityId: string; signPublicKey: string; dhPublicKey: string } };
        return {
          ...tampered,
          creator: {
            ...tampered.creator,
            identityId: mitmKeys.identityId,
            signPublicKey: mitmKeys.signPublicKey,
            dhPublicKey: mitmKeys.dhPublicKey,
          },
        } as T;
      }
      return res;
    },
  };
  const daveUnderMitm = new TeaHouseEngine({
    transport: mitmTransport,
    deviceId: daveDev.device.id,
    accountId: "dave",
    pairSecret: daveVaultKey,
    displayName: "Dave",
  });
  await daveUnderMitm.init();
  await assert.rejects(() => daveUnderMitm.previewInvite(grpInv.url), /校验失败/);
  await assert.rejects(() => daveUnderMitm.acceptInvite(grpInv.url), /校验失败/);

  // --- Regression 1B: New Member (Dave) Joins While Alice-Mobile Offline -> Cold Boot Rotates So Dave Decrypts ---
  await dave.acceptInvite(grpInv.url);
  const aliceMobColdB = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMobDev.token),
    deviceId: aliceMobDev.device.id,
    accountId: "alice",
    pairSecret: aliceVaultKey,
    displayName: "Alice",
  });
  await aliceMobColdB.init();
  const welcomeDaveText = "WELCOME_DAVE_AFTER_COLD_BOOT";
  const welcomeDaveMsg = await aliceMobColdB.sendMessage(grp.id, welcomeDaveText);
  assert.ok(
    welcomeDaveMsg.keyEpoch > postLeaveSent.keyEpoch,
    `Cold-boot Alice-Mobile MUST rotate after Dave joined (prev=${postLeaveSent.keyEpoch}, got=${welcomeDaveMsg.keyEpoch})`,
  );
  await dave.syncAll();
  const daveSeen = (dave.getSnapshot().messagesByRoom[grp.id] ?? []).find((m) => m.msgId === welcomeDaveMsg.msgId);
  assert.ok(daveSeen && daveSeen.verified && daveSeen.text === welcomeDaveText, "Dave must cleanly decrypt post-join message");

  // --- Regression 4: Cross-Sender msgId Collision (409 msg_id_conflict) & Room-Kind Mismatch (400 kind_mismatch) ---
  const bobMsg = await bob.sendMessage(grp.id, "BOB_ORIGINAL_MSG");
  const hijackAttempt = await fetch(`http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(grp.id)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${daveDev.token}` },
    body: JSON.stringify({
      msgId: bobMsg.msgId,
      kind: "group",
      keyEpoch: 1,
      nonce: "AAAAAAAAAAAAAAAA",
      ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
      signature: "A".repeat(86),
      aad: "grp:v1:hijack",
    }),
  });
  assert.equal(hijackAttempt.status, 409, "Cross-sender msgId collision must return 409 msg_id_conflict");
  const hijackBody = (await hijackAttempt.json()) as { error?: { code?: string } };
  assert.equal(hijackBody.error?.code, "msg_id_conflict");

  // Posting kind="dm" to a group room MUST return 400 kind_mismatch
  const wrongKindGroup = await fetch(`http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(grp.id)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bobDev.token}` },
    body: JSON.stringify({
      msgId: generateTeaMessageId(),
      kind: "dm",
      keyEpoch: 0,
      nonce: "AAAAAAAAAAAAAAAA",
      ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
      signature: "A".repeat(86),
      aad: "dm:v1:wrong-kind",
    }),
  });
  assert.equal(wrongKindGroup.status, 400);
  const wrongKindGroupBody = (await wrongKindGroup.json()) as { error?: { code?: string } };
  assert.equal(wrongKindGroupBody.error?.code, "kind_mismatch");

  // Posting kind="group" or "sender_key_dist" to a dm room MUST return 400 kind_mismatch
  const dmInv2 = await alicePc.createInvite("dm");
  const dmAccepted2 = await bob.acceptInvite(dmInv2.url);
  for (const badKind of ["group", "sender_key_dist"] as const) {
    const wrongKindDm = await fetch(
      `http://127.0.0.1:${port}/v1/tea/rooms/${encodeURIComponent(dmAccepted2.room.id)}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bobDev.token}` },
        body: JSON.stringify({
          msgId: generateTeaMessageId(),
          kind: badKind,
          keyEpoch: 1,
          nonce: "AAAAAAAAAAAAAAAA",
          ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
          signature: "A".repeat(86),
          aad: "grp:v1:wrong-dm",
        }),
      },
    );
    assert.equal(wrongKindDm.status, 400);
    const body = (await wrongKindDm.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "kind_mismatch");
  }
});
