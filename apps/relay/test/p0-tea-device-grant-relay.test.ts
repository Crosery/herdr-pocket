/**
 * Permanent P0 Regression & Concurrency Stress Suite (`v0.3.46-beta.15`):
 * Relay Zero-Knowledge Device Grant Signaling (`/v1/tea/device-grants/*` + WS events).
 * - 0 plaintext private keys / vaultSyncKey in SQLite (`tea_device_grants`)
 * - Cross-account 403, self-grant 403, forged Ed25519 signature 400, forbidden plaintext field 400
 * - Single-use consume wipes `envelope_json` & rejects replay (`410 grant_already_consumed`)
 * - TTL expiry (`410 grant_expired`) & automatic pruning
 * - 16-way concurrent grant storm bounded at `TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT = 16`
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT,
  TeaHouseEngine,
  bytesToBase64Url,
  generateTeaDeviceGrantKeypair,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  openTeaDeviceKeyGrant,
  sealTeaDeviceKeyGrant,
  type ServerFrame,
  type TeaDeviceGrantPendingResponse,
  type TeaDeviceGrantRequestResponse,
  type TeaDeviceGrantStatusResponse,
  type TeaTransport,
  type TeaTransportRequestOptions,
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

async function openViewerWs(port: number, token: string): Promise<{ ws: WebSocket; frames: ServerFrame[]; close: () => void }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
  const frames: ServerFrame[] = [];
  ws.on("message", (raw) => {
    try { frames.push(JSON.parse(String(raw)) as ServerFrame); } catch { /* ignore */ }
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS connect timeout")), 5_000);
    ws.once("open", () => { clearTimeout(t); resolve(); });
    ws.once("error", (err) => { clearTimeout(t); reject(err); });
  });
  return { ws, frames, close: () => ws.close() };
}

async function waitForFrame(frames: ServerFrame[], pred: (f: ServerFrame) => boolean, timeoutMs = 4_000): Promise<ServerFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS frame (seen ${frames.length})`);
}

test("Relay device grants enforce zero-knowledge SQLite, WS push, cross-account 403, self-grant 403, single-use replay 410, TTL expiry, and 16-way storm cap", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-devgrant-relay-"));
  const dbPath = path.join(tmpDir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-devgrant-test",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const aliceMac = relay.store.createDevice({ kind: "viewer", name: "Alice Mac" });
  const alicePhone = relay.store.createDevice({ kind: "viewer", name: "Alice iPhone" });
  const bobMac = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });
  const hostDev = relay.store.createDevice({ kind: "host", name: "Build Host" });

  const aliceSyncKey = generateTeaVaultSyncKey();
  const aliceEngine = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMac.token),
    deviceId: aliceMac.device.id,
    accountId: "default",
    pairSecret: aliceSyncKey,
    displayName: "Alice",
  });
  const bobEngine = new TeaHouseEngine({
    transport: makeHttpTransport(port, bobMac.token),
    deviceId: bobMac.device.id,
    accountId: "bob",
    pairSecret: generateTeaVaultSyncKey(),
    displayName: "Bob",
  });
  const [aliceId] = await Promise.all([aliceEngine.init(), bobEngine.init()]);
  const aliceKeys = aliceEngine.getIdentityKeys()!;
  const bobKeys = bobEngine.getIdentityKeys()!;

  const aliceMacWs = await openViewerWs(port, aliceMac.token);
  const alicePhoneWs = await openViewerWs(port, alicePhone.token);
  const bobWs = await openViewerWs(port, bobMac.token);
  t.after(() => {
    aliceMacWs.close();
    alicePhoneWs.close();
    bobWs.close();
  });

  // 1. Auth & forbidden plaintext field gates
  const hostReq = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${hostDev.token}` },
    body: JSON.stringify({ requesterDhPublicKey: generateTeaDeviceGrantKeypair().dhPublicKey }),
  });
  assert.equal(hostReq.status, 401);

  const leakReq = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
    body: JSON.stringify({
      requesterDhPublicKey: generateTeaDeviceGrantKeypair().dhPublicKey,
      vaultSyncKey: aliceSyncKey,
    }),
  });
  assert.equal(leakReq.status, 400);

  // Cross-account request: Bob (bound to "bob") requesting "default" -> 403
  const crossReq = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bobMac.token}` },
    body: JSON.stringify({
      accountId: "default",
      requesterDhPublicKey: generateTeaDeviceGrantKeypair().dhPublicKey,
    }),
  });
  assert.equal(crossReq.status, 403);

  // 2. Valid grant request from Alice's unbound iPhone -> WS push to Alice Mac (and NOT Bob!)
  const phoneKp = generateTeaDeviceGrantKeypair();
  const reqRes = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
    body: JSON.stringify({ accountId: "default", requesterDhPublicKey: phoneKp.dhPublicKey }),
  });
  assert.equal(reqRes.status, 200);
  const reqJson = (await reqRes.json()) as TeaDeviceGrantRequestResponse;
  assert.ok(reqJson.requestId.startsWith("tdg_"));
  assert.equal(reqJson.onlineBoundDeviceCount, 1);
  assert.deepEqual(reqJson.onlineBoundDeviceNames, ["Alice Mac"]);

  const wsReq = await waitForFrame(
    aliceMacWs.frames,
    (f) => f.type === "tea_event" && f.event.kind === "device_key_grant_requested" && f.event.grant.requestId === reqJson.requestId,
  );
  assert.equal(wsReq.type, "tea_event");
  assert.equal(
    bobWs.frames.some((f) => f.type === "tea_event" && f.event.kind === "device_key_grant_requested"),
    false,
    "Bob must NEVER see Alice's grant request",
  );

  // Pending list visible to Alice Mac, NOT to Bob
  const pendingAlice = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/pending`, {
      headers: { authorization: `Bearer ${aliceMac.token}` },
    })
  ).json()) as TeaDeviceGrantPendingResponse;
  assert.equal(pendingAlice.grants.length, 1);
  assert.equal(pendingAlice.grants[0]!.requestId, reqJson.requestId);

  const pendingBob = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/pending`, {
      headers: { authorization: `Bearer ${bobMac.token}` },
    })
  ).json()) as TeaDeviceGrantPendingResponse;
  assert.equal(pendingBob.grants.length, 0);

  // 3. Cross-account fulfill (Bob) -> 403; forged signature from Alice Mac -> 400
  const validEnv = await sealTeaDeviceKeyGrant({
    requestId: reqJson.requestId,
    accountId: "default",
    requesterDeviceId: alicePhone.device.id,
    requesterDhPublicKey: phoneKp.dhPublicKey,
    granterKeys: aliceKeys,
    vaultSyncKey: aliceSyncKey,
  });

  const bobFulfill = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bobMac.token}` },
    body: JSON.stringify({ envelope: validEnv }),
  });
  assert.equal(bobFulfill.status, 403);

  const forgedEnv = await sealTeaDeviceKeyGrant({
    requestId: reqJson.requestId,
    accountId: "default",
    requesterDeviceId: alicePhone.device.id,
    requesterDhPublicKey: phoneKp.dhPublicKey,
    granterKeys: bobKeys,
    vaultSyncKey: aliceSyncKey,
  });
  const forgedFulfill = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
    body: JSON.stringify({ envelope: forgedEnv }),
  });
  assert.equal(forgedFulfill.status, 400);

  // 4. Self-grant rejected (403 self_grant_forbidden) even if requester is already bound!
  const selfKp = generateTeaDeviceGrantKeypair();
  const selfReq = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
      body: JSON.stringify({ accountId: "default", requesterDhPublicKey: selfKp.dhPublicKey }),
    })
  ).json()) as TeaDeviceGrantRequestResponse;
  const selfEnv = await sealTeaDeviceKeyGrant({
    requestId: selfReq.requestId,
    accountId: "default",
    requesterDeviceId: aliceMac.device.id,
    requesterDhPublicKey: selfKp.dhPublicKey,
    granterKeys: aliceKeys,
    vaultSyncKey: aliceSyncKey,
  });
  const selfFulfill = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${selfReq.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
    body: JSON.stringify({ envelope: selfEnv }),
  });
  assert.equal(selfFulfill.status, 403);

  // 5. Alice Mac fulfills iPhone's grant -> WS push to iPhone -> zero plaintext in SQLite -> single-use consume
  const okFulfill = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
    body: JSON.stringify({ envelope: validEnv }),
  });
  assert.equal(okFulfill.status, 200);

  await waitForFrame(
    alicePhoneWs.frames,
    (f) => f.type === "tea_event" && f.event.kind === "device_key_grant_fulfilled" && f.event.requestId === reqJson.requestId,
  );

  // Direct SQLite audit BEFORE consume: ZERO plaintext private keys / vaultSyncKey
  const auditDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => auditDb.close());
  const rawRows = JSON.stringify(auditDb.prepare("SELECT * FROM tea_device_grants").all());
  assert.equal(rawRows.includes(aliceKeys.signPrivateKey), false, "SQLite must NEVER hold signPrivateKey");
  assert.equal(rawRows.includes(aliceKeys.dhPrivateKey), false, "SQLite must NEVER hold dhPrivateKey");
  assert.equal(rawRows.includes(aliceSyncKey), false, "SQLite must NEVER hold vaultSyncKey");

  // Non-requester (Alice Mac or Bob) reading iPhone's grant -> 403
  const stealRes = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}`, {
    headers: { authorization: `Bearer ${bobMac.token}` },
  });
  assert.equal(stealRes.status, 403);

  // First GET by requester consumes & decrypts exact keys
  const consume1 = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}`, {
    headers: { authorization: `Bearer ${alicePhone.token}` },
  });
  assert.equal(consume1.status, 200);
  const consumeJson = (await consume1.json()) as TeaDeviceGrantStatusResponse;
  assert.equal(consumeJson.status, "fulfilled");
  assert.ok(consumeJson.envelope);
  const opened = await openTeaDeviceKeyGrant({
    requestId: reqJson.requestId,
    accountId: "default",
    requesterDeviceId: alicePhone.device.id,
    requesterDhPrivateKey: phoneKp.dhPrivateKey,
    requesterDhPublicKey: phoneKp.dhPublicKey,
    expectedGranterIdentityId: aliceId.identityId,
    expectedGranterSignPublicKey: aliceId.signPublicKey,
    envelope: consumeJson.envelope,
  });
  assert.ok(opened);
  assert.deepEqual(opened.identityKeys, aliceKeys);
  assert.equal(opened.vaultSyncKey, aliceSyncKey);

  // Verify SQLite wiped envelope_json immediately on consume & 2nd GET returns 410 replay error!
  const afterRow = auditDb
    .prepare("SELECT status, envelope_json FROM tea_device_grants WHERE request_id = ?")
    .get(reqJson.requestId) as { status: string; envelope_json: string | null };
  assert.equal(afterRow.status, "consumed");
  assert.equal(afterRow.envelope_json, null);

  const replayRes = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${reqJson.requestId}`, {
    headers: { authorization: `Bearer ${alicePhone.token}` },
  });
  assert.equal(replayRes.status, 410);

  // 6. TTL expiry check (custom 1s min TTL)
  const expKp = generateTeaDeviceGrantKeypair();
  const expReq = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
      body: JSON.stringify({ accountId: "default", requesterDhPublicKey: expKp.dhPublicKey, ttlMs: 1_000 }),
    })
  ).json()) as TeaDeviceGrantRequestResponse;
  await new Promise((r) => setTimeout(r, 1_100));
  const expStatus = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${expReq.requestId}`, {
    headers: { authorization: `Bearer ${alicePhone.token}` },
  });
  assert.equal(expStatus.status, 410);

  // 7. 16-way concurrent grant storm bounded at TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT (16)
  // Note: `selfReq` above is still 1 pending row on "default", so firing 24 concurrent requests
  // must yield strictly <= 16 total pending rows in SQLite and reject overflow with 429!
  const stormStatuses = await Promise.all(
    Array.from({ length: 24 }, () =>
      fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
        body: JSON.stringify({
          accountId: "default",
          requesterDhPublicKey: generateTeaDeviceGrantKeypair().dhPublicKey,
        }),
      }).then((r) => r.status),
    ),
  );
  const okCount = stormStatuses.filter((s) => s === 200).length;
  const limitedCount = stormStatuses.filter((s) => s === 429).length;
  assert.equal(okCount + limitedCount, 24);
  assert.ok(limitedCount >= 8, `Expected >= 8 rate-limited 429s in 24-way storm, got ${limitedCount}`);

  const dbPending = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_device_grants WHERE account_id = 'default' AND status = 'pending'")
    .get() as { cnt: number };
  assert.equal(
    Number(dbPending.cnt),
    TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT,
    "Pending grants in SQLite must stay strictly bounded at 16",
  );

  // 8. [QA P1-2] Relay rejects all RFC 7748 low-order points & non-canonical encodings (400)
  for (const hex of [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0900000000000000000000000000000000000000000000000000000000000080",
  ]) {
    const badPub = bytesToBase64Url(Uint8Array.from(Buffer.from(hex, "hex")));
    const badRes = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
      body: JSON.stringify({ accountId: "default", requesterDhPublicKey: badPub }),
    });
    assert.equal(badRes.status, 400, `Relay must reject RFC 7748 bad pubkey ${hex.slice(0, 10)}`);
  }

  // 9. [QA P2-2] Unconditional clearForAccount on resetAccountIdentity wipes all 16 pending grants
  relay.tea.resetAccountIdentity(aliceMac.device.id, { accountId: "default", confirmReset: true });
  const afterResetCnt = auditDb
    .prepare("SELECT COUNT(*) AS cnt FROM tea_device_grants WHERE account_id = 'default'")
    .get() as { cnt: number };
  assert.equal(Number(afterResetCnt.cnt), 0, "resetAccountIdentity must unconditionally clear tea_device_grants");

  // Re-init Alice on "default" to verify [QA P1-3] array-nested secret rejection + 11-field whitelist stripping
  const aliceReborn = new TeaHouseEngine({
    transport: makeHttpTransport(port, aliceMac.token),
    deviceId: aliceMac.device.id,
    accountId: "default",
    pairSecret: aliceSyncKey,
    displayName: "Alice",
  });
  await aliceReborn.init();
  const cleanKp = generateTeaDeviceGrantKeypair();
  const arrLeak = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
    body: JSON.stringify({
      accountId: "default",
      requesterDhPublicKey: cleanKp.dhPublicKey,
      nested: [{ deep: [{ signPrivateKey: "leaked_inside_array" }] }],
    }),
  });
  assert.equal(arrLeak.status, 400, "Array-nested forbidden secret field must be rejected");

  const wlReq = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/request`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alicePhone.token}` },
      body: JSON.stringify({ accountId: "default", requesterDhPublicKey: cleanKp.dhPublicKey }),
    })
  ).json()) as TeaDeviceGrantRequestResponse;
  const wlEnv = await sealTeaDeviceKeyGrant({
    requestId: wlReq.requestId,
    accountId: "default",
    requesterDeviceId: alicePhone.device.id,
    requesterDhPublicKey: cleanKp.dhPublicKey,
    granterKeys: aliceReborn.getIdentityKeys()!,
    vaultSyncKey: aliceSyncKey,
  });
  const arrFulfillLeak = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${wlReq.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
    body: JSON.stringify({ envelope: { ...wlEnv, extraArr: [{ vaultSyncKey: aliceSyncKey }] } }),
  });
  assert.equal(arrFulfillLeak.status, 400, "Array-nested secret in fulfill envelope must be rejected");

  // Extra unknown non-secret field MUST be stripped before SQLite persistence and GET/WS forwarding
  const extraFulfill = await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${wlReq.requestId}/fulfill`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${aliceMac.token}` },
    body: JSON.stringify({ envelope: { ...wlEnv, injectedExtraField: "SHOULD_BE_STRIPPED_999" } }),
  });
  assert.equal(extraFulfill.status, 200);
  const storedJson = (
    auditDb.prepare("SELECT envelope_json FROM tea_device_grants WHERE request_id = ?").get(wlReq.requestId) as {
      envelope_json: string;
    }
  ).envelope_json;
  assert.equal(storedJson.includes("SHOULD_BE_STRIPPED_999"), false, "Unknown extra fields must NEVER be stored in SQLite");
  const wlGot = (await (
    await fetch(`http://127.0.0.1:${port}/v1/tea/device-grants/${wlReq.requestId}`, {
      headers: { authorization: `Bearer ${alicePhone.token}` },
    })
  ).json()) as TeaDeviceGrantStatusResponse;
  assert.equal(JSON.stringify(wlGot).includes("SHOULD_BE_STRIPPED_999"), false, "Unknown extra fields must NEVER be forwarded");
  assert.equal(Object.keys(wlGot.envelope!).length, 11);
});
