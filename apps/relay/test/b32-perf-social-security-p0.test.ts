/**
 * Deterministic P0 regression suite for Official Server Zero-Trust Security,
 * Vault-Sealed `tea_consults` Persistence, and Privacy-Preserving Handle Discovery.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { generateTeaIdentityKeys, signTeaDeviceBindProof, type ServerFrame } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  CORRUPT_SEALED_CONSULT_PLACEHOLDER,
  SEALED_CONSULT_PREFIX,
  isSealedConsultText,
  openConsultText,
  sealConsultText,
} from "../src/teaConsultSeal.ts";
import { OPAQUE_TENANT_DENIAL_MESSAGE, parseTenantId, type TenantContext } from "../src/tenantIsolation.ts";
import { normalizeSocialHandle } from "../src/socialHandleDiscovery.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function openWsCollector(url: string, token: string) {
  const frames: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  cleanups.push(() => {
    try { ws.close(); } catch { /* noop */ }
  });
  ws.on("message", (raw) => {
    frames.push(JSON.parse(String(raw)) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const waitFor = async (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = frames.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timeout waiting for WS frame; got=${frames.map((f) => String(f.type)).join(",")}`);
  };
  return { ws, frames, waitFor };
}

function makeTenantCtx(tenant: string, principalId: string): TenantContext {
  return {
    tenantId: parseTenantId(tenant),
    principalId,
    principalKind: "device",
    authPlane: "control_plane",
    canDecryptE2eeContent: false,
  };
}

describe("B32 Zero-Trust RPC Isolation, Sealed tea_consults & Privacy Handle Discovery", () => {
  it("blocks cross-tenant routeRpc() signaling (direct.offer / webrtc.offer / terminal.read) and ACP host discovery while allowing same-tenant RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-zt-rpc-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-b32-zt",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      pluginModelSyncIntervalMs: 0,
      log: () => {},
      official: { requireDeviceBindProof: false },
    });
    cleanups.push(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    const hostA = relay.store.createDevice({ name: "Host-Alpha", kind: "host" });
    const viewerA = relay.store.createDevice({ name: "Viewer-Alpha", kind: "viewer" });
    const viewerB = relay.store.createDevice({ name: "Viewer-Beta", kind: "viewer" });
    const hostB = relay.store.createDevice({ name: "Host-Beta", kind: "host" });

    relay.official.tenants.bindDevice(makeTenantCtx("tenant-alpha", hostA.device.id), hostA.device.id, { proof: { kind: "device_token", token: hostA.token } });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-alpha", viewerA.device.id), viewerA.device.id, { proof: { kind: "device_token", token: viewerA.token } });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-beta", viewerB.device.id), viewerB.device.id, { proof: { kind: "device_token", token: viewerB.token } });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-beta", hostB.device.id), hostB.device.id, { proof: { kind: "device_token", token: hostB.token } });

    const wsHostA = await openWsCollector(`ws://127.0.0.1:${port}/v1/ws`, hostA.token);
    await wsHostA.waitFor((f) => f.type === "welcome");
    // Auto-reply to any RPC that ever reaches hostA
    const hostAReceivedRpc: Array<Record<string, unknown>> = [];
    wsHostA.ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === "rpc") {
        hostAReceivedRpc.push(msg);
        wsHostA.ws.send(JSON.stringify({ type: "rpc_result", id: msg.id, result: { ok: true, from: hostA.device.id } }));
      }
    });

    const wsViewerA = await openWsCollector(`ws://127.0.0.1:${port}/v1/ws`, viewerA.token);
    const wsViewerB = await openWsCollector(`ws://127.0.0.1:${port}/v1/ws`, viewerB.token);
    await wsViewerA.waitFor((f) => f.type === "snapshot");
    await wsViewerB.waitFor((f) => f.type === "snapshot");

    // Cross-tenant viewerB attempts direct.offer, webrtc.offer, and terminal.read against hostA -> all must be forbidden
    for (const method of ["direct.offer", "webrtc.offer", "terminal.read"] as const) {
      const id = `cross-${method}`;
      wsViewerB.ws.send(JSON.stringify({ type: "rpc", id, to: hostA.device.id, method, params: {} }));
      const reply = (await wsViewerB.waitFor((f) => f.type === "rpc_result" && f.id === id)) as Extract<ServerFrame, { type: "rpc_result" }>;
      assert.equal(reply.error?.code, "forbidden", `${method} must be rejected cross-tenant`);
      assert.equal(reply.error?.message, OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    assert.equal(hostAReceivedRpc.length, 0, "Host-Alpha must NEVER receive cross-tenant forwarded RPCs");

    // Cross-tenant ACP discovery HTTP route targeting hostA must also be rejected with 403
    const acpCross = await fetch(`${baseUrl}/v1/assistant/acp/harnesses?deviceId=${encodeURIComponent(hostA.device.id)}`, {
      headers: { authorization: `Bearer ${viewerB.token}` },
    });
    assert.equal(acpCross.status, 403);

    // Same-tenant viewerA -> hostA succeeds cleanly
    wsViewerA.ws.send(JSON.stringify({ type: "rpc", id: "same-1", to: hostA.device.id, method: "host.info", params: {} }));
    const okReply = (await wsViewerA.waitFor((f) => f.type === "rpc_result" && f.id === "same-1")) as Extract<ServerFrame, { type: "rpc_result" }>;
    assert.equal(okReply.error, undefined);
    assert.deepEqual(okReply.result, { ok: true, from: hostA.device.id });
    assert.equal(hostAReceivedRpc.length, 1);
  });

  it("seals newly written tea_consults question/reply with Relay vault AES-256-GCM while keeping legacy plaintext rows readable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-consult-seal-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-b32-seal",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      pluginModelSyncIntervalMs: 0,
      log: () => {},
    });
    cleanups.push(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const devA = relay.store.createDevice({ name: "Phone-A", kind: "viewer" }).device;
    const devB = relay.store.createDevice({ name: "Phone-B", kind: "viewer" }).device;
    const keysA = generateTeaIdentityKeys();
    const keysB = generateTeaIdentityKeys();
    const idA = relay.tea.registerIdentityAndBindDevice({
      deviceId: devA.id,
      accountId: "acct-a",
      displayName: "Alice",
      signPublicKey: keysA.signPublicKey,
      dhPublicKey: keysA.dhPublicKey,
      proofSignature: signTeaDeviceBindProof(keysA, devA.id),
    }).identity;
    const idB = relay.tea.registerIdentityAndBindDevice({
      deviceId: devB.id,
      accountId: "acct-b",
      displayName: "Bob",
      signPublicKey: keysB.signPublicKey,
      dhPublicKey: keysB.dhPublicKey,
      proofSignature: signTeaDeviceBindProof(keysB, devB.id),
    }).identity;
    const now = Date.now();
    relay.store.database()
      .prepare("INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at) VALUES (?, ?, 0, '在线', ?, ?)")
      .run(idA.identityId, idB.identityId, now, now);
    relay.store.database()
      .prepare("INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at) VALUES (?, ?, 0, '在线', ?, ?)")
      .run(idB.identityId, idA.identityId, now, now);

    const secretQuestion = "核心加密架构的内部评审结论是什么？";
    const secretReply = "采用双层隔离与保险箱落盘，零明文存储。";
    const created = relay.tea.createPeerConsult({
      requesterIdentityId: idA.identityId,
      targetIdentityId: idB.identityId,
      question: secretQuestion,
    });
    assert.equal(created.record.question, secretQuestion);

    const answered = relay.tea.answerPeerConsult(created.record.consultId, idB.identityId, secretReply);
    assert.equal(answered.record.reply, secretReply);

    // Inspect raw SQLite row directly: MUST be sealed:v1 ciphertext with ZERO plaintext substrings!
    const rawRow = relay.store.database()
      .prepare("SELECT question, reply FROM tea_consults WHERE consult_id = ?")
      .get(created.record.consultId) as { question: string; reply: string };
    assert.ok(isSealedConsultText(rawRow.question), "question must be sealed at rest");
    assert.ok(isSealedConsultText(rawRow.reply), "reply must be sealed at rest");
    assert.equal(rawRow.question.includes(secretQuestion), false, "SQLite question must NOT contain plaintext");
    assert.equal(rawRow.reply.includes(secretReply), false, "SQLite reply must NOT contain plaintext");

    // Re-read via API decodes cleanly
    const fetched = relay.tea.getPeerConsult(created.record.consultId);
    assert.equal(fetched?.question, secretQuestion);
    assert.equal(fetched?.reply, secretReply);

    // Legacy pre-upgrade plaintext row remains readable without migration error
    relay.store.database()
      .prepare(
        `INSERT INTO tea_consults (consult_id, room_id, requester_identity_id, target_identity_id, question, reply, status, created_at, replied_at)
         VALUES ('tc_legacy_plain', 'dm_legacy', ?, ?, 'legacy plain question', 'legacy plain reply', 'answered', ?, ?)`,
      )
      .run(idA.identityId, idB.identityId, now - 1000, now - 500);
    const legacy = relay.tea.getPeerConsult("tc_legacy_plain");
    assert.equal(legacy?.question, "legacy plain question");
    assert.equal(legacy?.reply, "legacy plain reply");

    // Wrong key / corrupted sealed envelope fails closed to safe placeholder
    const otherSealer = new Sealer(null);
    const wrongKeyOpened = openConsultText(otherSealer, sealConsultText(new Sealer(null), "top-secret"));
    assert.equal(wrongKeyOpened, CORRUPT_SEALED_CONSULT_PLACEHOLDER);
    assert.equal(openConsultText(otherSealer, `${SEALED_CONSULT_PREFIX}{broken`), CORRUPT_SEALED_CONSULT_PLACEHOLDER);
  });

  it("enforces privacy visibility levels, opaque 404 for hidden handles, and anti-enumeration rate limits on /v1/social/handle/*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-social-handle-"));
    let clock = 1_767_200_000_000;
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-b32-handle",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      pluginModelSyncIntervalMs: 0,
      log: () => {},
      official: {
        requireDeviceBindProof: false,
        now: () => clock,
        socialDiscovery: { lookupLimitPerWindow: 3, lookupWindowMs: 60_000 },
      },
    });
    cleanups.push(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Canonical handle validator rejects reserved/invalid handles
    assert.equal(normalizeSocialHandle("@Alice_Dev@pocket.example.com"), "alice_dev");
    assert.throws(() => normalizeSocialHandle("admin"), /保留/);
    assert.throws(() => normalizeSocialHandle("al*"), /句柄/);

    const devA = relay.store.createDevice({ name: "Alice-Phone", kind: "viewer" });
    const devB = relay.store.createDevice({ name: "Bob-Phone", kind: "viewer" });
    const devC = relay.store.createDevice({ name: "Carol-Phone", kind: "viewer" });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-alice", devA.device.id), devA.device.id, { proof: { kind: "device_token", token: devA.token } });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-bob", devB.device.id), devB.device.id, { proof: { kind: "device_token", token: devB.token } });
    relay.official.tenants.bindDevice(makeTenantCtx("tenant-carol", devC.device.id), devC.device.id, { proof: { kind: "device_token", token: devC.token } });

    // Alice registers with visibility="off" (hidden)
    const putAlice = await fetch(`${baseUrl}/v1/social/handle/profile`, {
      method: "PUT",
      headers: { authorization: `Bearer ${devA.token}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "@alice_hidden", visibility: "off", displayName: "Alice", specialties: ["Rust"] }),
    });
    assert.equal(putAlice.status, 200);

    // Bob registers with visibility="exact" (exact-match only, not in directory)
    const putBob = await fetch(`${baseUrl}/v1/social/handle/profile`, {
      method: "PUT",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "@bob_exact", visibility: "exact", displayName: "Bob", specialties: ["Security"] }),
    });
    assert.equal(putBob.status, 200);

    // Carol tries to hijack Bob's handle -> 409 handle_taken
    const conflict = await fetch(`${baseUrl}/v1/social/handle/profile`, {
      method: "PUT",
      headers: { authorization: `Bearer ${devC.token}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "bob_exact", visibility: "directory", displayName: "Carol" }),
    });
    assert.equal(conflict.status, 409);

    // Carol registers with visibility="directory" (opt-in directory)
    const putCarol = await fetch(`${baseUrl}/v1/social/handle/profile`, {
      method: "PUT",
      headers: { authorization: `Bearer ${devC.token}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "@carol_dir", visibility: "directory", displayName: "Carol", bio: "分布式工程师", specialties: ["Rust", "P2P"] }),
    });
    assert.equal(putCarol.status, 200);

    // Lookup 1 (Carol -> hidden Alice): opaque 404 (indistinguishable from nonexistent handle)
    const lookupHidden = await fetch(`${baseUrl}/v1/social/handle/lookup?handle=alice_hidden`, {
      headers: { authorization: `Bearer ${devC.token}` },
    });
    assert.equal(lookupHidden.status, 404);

    // Lookup 2 (Carol -> exact Bob): 200, no tenantId leaked
    const lookupExact = await fetch(`${baseUrl}/v1/social/handle/lookup?handle=@bob_exact`, {
      headers: { authorization: `Bearer ${devC.token}` },
    });
    assert.equal(lookupExact.status, 200);
    const exactJson = (await lookupExact.json()) as { profile: Record<string, unknown> };
    assert.equal(exactJson.profile.handle, "bob_exact");
    assert.equal("tenantId" in exactJson.profile, false, "public handle card must never expose tenantId");

    // Lookup 3 (Carol -> directory): lists ONLY visibility="directory" (Carol), hides Alice (off) & Bob (exact)
    const dirRes = await fetch(`${baseUrl}/v1/social/handle/directory?specialty=Rust`, {
      headers: { authorization: `Bearer ${devC.token}` },
    });
    assert.equal(dirRes.status, 200);
    const dirJson = (await dirRes.json()) as { profiles: Array<{ handle: string }> };
    assert.deepEqual(dirJson.profiles.map((p) => p.handle), ["carol_dir"]);

    // Lookup 4 (exceeds anti-enumeration limit 3/min) -> 429 rate_limited with Retry-After
    const rateLimited = await fetch(`${baseUrl}/v1/social/handle/lookup?handle=bob_exact`, {
      headers: { authorization: `Bearer ${devC.token}` },
    });
    assert.equal(rateLimited.status, 429);
    assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);

    // Advancing clock beyond sliding window restores quota
    clock += 61_000;
    const afterWindow = await fetch(`${baseUrl}/v1/social/handle/lookup?handle=bob_exact`, {
      headers: { authorization: `Bearer ${devC.token}` },
    });
    assert.equal(afterWindow.status, 200);
  });
});
