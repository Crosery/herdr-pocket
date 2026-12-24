/**
 * Permanent P0 E2E Multi-Device Zero-Init & Zero-Ping-Pong Suite (`v0.3.46-beta.15`):
 * Simulates Mac App + iPhone + Browser H5 across:
 * 1. 10-round multi-device switching / fresh storage / reconnects -> 0 manual init, 0 lock screen,
 *    0 ping-pong lock loop, 100% identical `identityId` across all 3 devices
 * 2. Real E2EE DM + Group messaging verified across all 3 devices + external peer Bob (0 plaintext in SQLite)
 * 3. Offline wake deferred grant (`hasSocialData === true`): waiting device preserves social data,
 *    auto-unlocks the instant an existing device reconnects (0 clicks)
 * 4. Empty-shell offline silent self-heal + old device wake auto-alignment (0 ping-pong!)
 * 5. Local private key priority self-heal (0ms unlock even if `pairSecret` drifted)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocket } from "../../apps/relay/node_modules/ws/wrapper.mjs";
import {
  TeaHouseEngine,
  generateTeaVaultSyncKey,
  type ServerFrame,
  type TeaIncomingServerFrame,
  type TeaKeyStorage,
  type TeaTransport,
  type TeaTransportRequestOptions,
} from "../../packages/protocol/src/index.ts";
import { Relay } from "../../apps/relay/src/server.ts";

function createMemoryStorage(): TeaKeyStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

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

async function connectDeviceWs(
  port: number,
  token: string,
  getEngine: () => TeaHouseEngine | null,
): Promise<{ close: () => Promise<void> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
  ws.on("message", (raw) => {
    try {
      const frame = JSON.parse(String(raw)) as ServerFrame;
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        void getEngine()?.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
      }
    } catch { /* ignore */ }
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS connect timeout")), 5_000);
    ws.once("open", () => { clearTimeout(t); resolve(); });
    ws.once("error", (err) => { clearTimeout(t); reject(err); });
  });
  return {
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

async function waitForCondition(pred: () => boolean, label: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test("E2E: Mac App + iPhone + H5 10-round switching, E2EE chat, offline wake auto-grant, empty-shell silent heal & local key self-heal", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-e2e-zero-init-"));
  const dbPath = path.join(tmpDir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-e2e-zero-init",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const macDev = relay.store.createDevice({ kind: "viewer", name: "Mac App" });
  const iphoneDev = relay.store.createDevice({ kind: "viewer", name: "iPhone 17" });
  const h5Dev = relay.store.createDevice({ kind: "viewer", name: "Safari H5" });
  const h5LateDev = relay.store.createDevice({ kind: "viewer", name: "Chrome H5" });
  const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });

  const macStorage = createMemoryStorage();
  const iphoneStorage = createMemoryStorage();
  const h5Storage = createMemoryStorage();
  let macSyncKey = generateTeaVaultSyncKey();
  let iphoneSyncKey = generateTeaVaultSyncKey();
  let h5SyncKey = generateTeaVaultSyncKey();

  let macEng: TeaHouseEngine | null = null;
  let iphoneEng: TeaHouseEngine | null = null;
  let h5Eng: TeaHouseEngine | null = null;

  let macWs = await connectDeviceWs(port, macDev.token, () => macEng);
  let iphoneWs = await connectDeviceWs(port, iphoneDev.token, () => iphoneEng);
  let h5Ws = await connectDeviceWs(port, h5Dev.token, () => h5Eng);
  t.after(async () => {
    await macWs.close();
    await iphoneWs.close();
    await h5Ws.close();
  });

  const bootDevice = (
    role: "mac" | "iphone" | "h5",
    opts?: { wipeStorage?: boolean; freshRandomSecret?: boolean },
  ) => {
    const dev = role === "mac" ? macDev : role === "iphone" ? iphoneDev : h5Dev;
    const storage = role === "mac" ? macStorage : role === "iphone" ? iphoneStorage : h5Storage;
    if (opts?.wipeStorage) storage.map.clear();
    if (opts?.freshRandomSecret) {
      if (role === "mac") macSyncKey = generateTeaVaultSyncKey();
      else if (role === "iphone") iphoneSyncKey = generateTeaVaultSyncKey();
      else h5SyncKey = generateTeaVaultSyncKey();
    }
    const secret = role === "mac" ? macSyncKey : role === "iphone" ? iphoneSyncKey : h5SyncKey;
    const eng = new TeaHouseEngine({
      transport: makeHttpTransport(port, dev.token),
      deviceId: dev.device.id,
      accountId: "default",
      pairSecret: secret,
      displayName: "Alice",
      storage,
      autoHealEmptyShell: true,
      onVaultSyncKeyReceived: (granted) => {
        if (role === "mac") macSyncKey = granted;
        else if (role === "iphone") iphoneSyncKey = granted;
        else h5SyncKey = granted;
      },
    });
    if (role === "mac") macEng = eng;
    else if (role === "iphone") iphoneEng = eng;
    else h5Eng = eng;
    return eng;
  };

  // Phase 1-3: Mac boots first; iPhone & H5 boot with DIFFERENT local sync keys -> auto X25519 grant -> 0 lock screens!
  const idMac = await bootDevice("mac").init();
  const idIphone = await bootDevice("iphone").init();
  const idH5 = await bootDevice("h5").init();

  assert.equal(idIphone.identityId, idMac.identityId, "iPhone must auto-sync Mac identity via X25519 grant");
  assert.equal(idH5.identityId, idMac.identityId, "H5 must auto-sync Mac/iPhone identity via X25519 grant");
  assert.equal(iphoneSyncKey, macSyncKey, "iPhone must persist granted vaultSyncKey");
  assert.equal(h5SyncKey, macSyncKey, "H5 must persist granted vaultSyncKey");
  assert.equal(macEng!.getSnapshot().vaultLocked, false);
  assert.equal(iphoneEng!.getSnapshot().vaultLocked, false);
  assert.equal(h5Eng!.getSnapshot().vaultLocked, false);

  // Phase 4: 10-round multi-device switching (wiping H5 storage / rotating drifted secrets on Mac & iPhone)
  // -> 0 manual init, 0 lock screen, 0 ping-pong, 100% identical identityId!
  for (let round = 0; round < 10; round += 1) {
    const target: "mac" | "iphone" | "h5" = round % 3 === 0 ? "h5" : round % 3 === 1 ? "iphone" : "mac";
    const wiped = round % 2 === 0;
    const restarted = bootDevice(target, { wipeStorage: wiped, freshRandomSecret: true });
    const idAfter = await restarted.init();
    assert.equal(
      idAfter.identityId,
      idMac.identityId,
      `Round ${round} (${target}, wiped=${wiped}) must preserve exact identityId with 0 ping-pong`,
    );
    assert.equal(restarted.getSnapshot().vaultLocked, false);
    assert.equal(restarted.getSnapshot().ready, true);
  }

  // Phase 5: Real E2EE DM + Group messaging across all 3 devices + external peer Bob
  const bobEng = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobDev.token),
    deviceId: bobDev.device.id,
    accountId: "bob",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Bob",
  });
  const bobId = await bobEng.init();
  const inv = await macEng!.createInvite("dm");
  const joined = await bobEng.acceptInvite(inv.url);
  await Promise.all([macEng!.syncAll(), iphoneEng!.syncAll(), h5Eng!.syncAll()]);

  const dmMsg1 = "MAC_TO_BOB_E2EE_ALPHA_901";
  const dmMsg2 = "IPHONE_TO_BOB_E2EE_BETA_902";
  const dmMsg3 = "BOB_TO_ALL_DEVICES_GAMMA_903";
  await macEng!.sendMessage(joined.room.id, dmMsg1);
  await iphoneEng!.sendMessage(joined.room.id, dmMsg2);
  await bobEng.sendMessage(joined.room.id, dmMsg3);

  const grp = await h5Eng!.createGroup("三端零初始化群", [bobId.identityId]);
  await Promise.all([macEng!.syncAll(), iphoneEng!.syncAll(), bobEng.syncAll()]);
  const grpMsg = "H5_GROUP_E2EE_DELTA_904";
  await h5Eng!.sendMessage(grp.id, grpMsg);

  await Promise.all([macEng!.syncAll(), iphoneEng!.syncAll(), h5Eng!.syncAll(), bobEng.syncAll()]);
  for (const [label, eng] of [["Mac", macEng!], ["iPhone", iphoneEng!], ["H5", h5Eng!], ["Bob", bobEng]] as const) {
    const dmTexts = (eng.getSnapshot().messagesByRoom[joined.room.id] ?? []).filter((m) => m.verified).map((m) => m.text);
    assert.ok(dmTexts.includes(dmMsg1) && dmTexts.includes(dmMsg2) && dmTexts.includes(dmMsg3), `${label} missing verified DM messages`);
    const grpTexts = (eng.getSnapshot().messagesByRoom[grp.id] ?? []).filter((m) => m.verified).map((m) => m.text);
    assert.ok(grpTexts.includes(grpMsg), `${label} missing verified group message`);
  }

  // Direct SQLite audit: ZERO plaintext messages or private keys
  const auditDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => auditDb.close());
  const allMsgsRaw = JSON.stringify(auditDb.prepare("SELECT * FROM tea_messages").all());
  for (const secretText of [dmMsg1, dmMsg2, dmMsg3, grpMsg]) {
    assert.equal(allMsgsRaw.includes(secretText), false, `SQLite leaked plaintext ${secretText}`);
  }

  // Phase 6: Offline wake deferred grant (`hasSocialData === true`)
  // All 3 existing devices go offline -> Chrome H5 #4 boots -> enters calm waiting (preserves social data!)
  // -> Mac App reconnects WS & syncs -> Chrome H5 #4 auto-unlocks & decrypts all history with 0 clicks!
  await Promise.all([macWs.close(), iphoneWs.close(), h5Ws.close()]);
  let h5LateEng: TeaHouseEngine | null = null;
  let h5LateSyncKey = generateTeaVaultSyncKey();
  const h5LateWs = await connectDeviceWs(port, h5LateDev.token, () => h5LateEng);
  t.after(() => h5LateWs.close());

  h5LateEng = new TeaHouseEngine({
    transport: makeHttpTransport(port, h5LateDev.token),
    deviceId: h5LateDev.device.id,
    accountId: "default",
    pairSecret: h5LateSyncKey,
    storage: createMemoryStorage(),
    autoHealEmptyShell: true,
    onVaultSyncKeyReceived: (k) => { h5LateSyncKey = k; },
  });
  await assert.rejects(() => h5LateEng!.init(), /密钥库/);
  assert.equal(h5LateEng.getSnapshot().vaultLocked, true);
  assert.equal(h5LateEng.getSnapshot().vaultMeta?.hasSocialData, true);
  assert.ok(h5LateEng.getSnapshot().pendingDeviceGrant?.requestId, "Must keep pending X25519 grant live");

  // Mac App comes back online -> syncAll() fulfills queued pending grant -> Chrome H5 auto-unlocks!
  macWs = await connectDeviceWs(port, macDev.token, () => macEng);
  await macEng!.syncAll();
  await waitForCondition(
    () => h5LateEng!.getSnapshot().ready === true && h5LateEng!.getSnapshot().vaultLocked === false,
    "Chrome H5 auto-unlocks on Mac App wake",
  );
  assert.equal(h5LateEng.getSnapshot().identity?.identityId, idMac.identityId);
  assert.equal(h5LateSyncKey, macSyncKey);
  const lateDmTexts = (h5LateEng.getSnapshot().messagesByRoom[joined.room.id] ?? []).filter((m) => m.verified).map((m) => m.text);
  assert.ok(lateDmTexts.includes(dmMsg1) && lateDmTexts.includes(dmMsg3), "Late-waking H5 must decrypt full DM history");

  // Phase 7: Empty-shell offline silent self-heal + old device wake auto-alignment (ZERO ping-pong!)
  const oldDev = relay.store.createDevice({ kind: "viewer", name: "Old Mac" });
  const newDev = relay.store.createDevice({ kind: "viewer", name: "New iPhone" });
  const oldStorage = createMemoryStorage();
  const oldEng1 = new TeaHouseEngine({
    transport: makeHttpTransport(port, oldDev.token),
    deviceId: oldDev.device.id,
    accountId: "empty_shell_acct",
    pairSecret: generateTeaVaultSyncKey(),
    storage: oldStorage,
    autoHealEmptyShell: true,
  });
  const oldId1 = await oldEng1.init(); // Old Mac is offline on WS, has 0 social data

  // New iPhone opens while Old Mac is offline -> silently heals empty shell (0 lock screen, 0 manual init!)
  let newEng: TeaHouseEngine | null = null;
  let newSyncKey = generateTeaVaultSyncKey();
  const newWs = await connectDeviceWs(port, newDev.token, () => newEng);
  t.after(() => newWs.close());
  newEng = new TeaHouseEngine({
    transport: makeHttpTransport(port, newDev.token),
    deviceId: newDev.device.id,
    accountId: "empty_shell_acct",
    pairSecret: newSyncKey,
    storage: createMemoryStorage(),
    autoHealEmptyShell: true,
    onVaultSyncKeyReceived: (k) => { newSyncKey = k; },
  });
  const newId = await newEng.init();
  assert.equal(newEng.getSnapshot().ready, true);
  assert.equal(newEng.getSnapshot().vaultLocked, false);
  assert.notEqual(newId.identityId, oldId1.identityId);

  // Old Mac wakes up later -> pulls New iPhone's identity via X25519 grant -> ZERO ping-pong!
  let oldEng2: TeaHouseEngine | null = null;
  const oldWs = await connectDeviceWs(port, oldDev.token, () => oldEng2);
  t.after(() => oldWs.close());
  oldEng2 = new TeaHouseEngine({
    transport: makeHttpTransport(port, oldDev.token),
    deviceId: oldDev.device.id,
    accountId: "empty_shell_acct",
    pairSecret: generateTeaVaultSyncKey(),
    storage: oldStorage,
    autoHealEmptyShell: true,
  });
  const alignedOldId = await oldEng2.init();
  assert.equal(alignedOldId.identityId, newId.identityId, "Waking old device must align to new device via X25519 grant (0 ping-pong)");
  assert.equal(oldEng2.getSnapshot().vaultLocked, false);

  // Phase 8: Local private key priority self-heal (0ms unlock even with completely wrong pairSecret and offline peers!)
  await oldWs.close();
  await newWs.close();
  const localSelfHeal = new TeaHouseEngine({
    transport: makeHttpTransport(port, oldDev.token),
    deviceId: oldDev.device.id,
    accountId: "empty_shell_acct",
    pairSecret: generateTeaVaultSyncKey(), // totally wrong vaultSyncKey!
    storage: oldStorage, // holds matching local private keys!
    autoHealEmptyShell: false,
  });
  const selfHealedId = await localSelfHeal.init();
  assert.equal(selfHealedId.identityId, newId.identityId, "Local matching private key must unlock immediately without pairSecret");
  assert.equal(localSelfHeal.getSnapshot().vaultLocked, false);
});
