/**
 * Permanent P0 End-to-End & Adversarial Security Suite (Track 1 `TICK-B8-1`):
 * Cross-Relay Zero-Knowledge E2EE Federation across ALL 5 Real-World Topologies:
 *
 * 1. Public Relay A <-> Public Relay B (DM E2EE over live HTTP + WS + landing HTML `?relay=` + 0 plaintext in both DBs)
 * 2. Public Relay A <-> Local/NAT Relay B (`publicUrl: ""`, outbound push + authenticated NAT pull catch-up)
 * 3. 3-Node Dual Local/NAT A <-> Public Zero-Knowledge Hub C <-> Local/NAT B (DM + Group, 0 plaintext across ALL 3 DBs!)
 * 4. Direct Cross-Relay Group Tea Table (Public A <-> Public B, X25519 Sender Key wrap exchange + encrypted group chat)
 * 5. 16-Way Concurrent Cross-Relay CAS Single-Use Invite Race (strictly 1 winner, 15 get 410)
 * 6. Full Adversarial Security Matrix:
 *    - SSRF (127.0.0.1, 10.0.0.1, 169.254.169.254, [::1], [::ffff:127.0.0.1], 2130706433, creds, file://, prod http://, mixed DNS, HTTP 302 redirect)
 *    - Actionable Chinese error on unreachable private/localhost remote invite link
 *    - Tampered `#k=`, forged `acceptProof`, forged `delegationCert`, forged `hubInviteProof`
 *    - Strict S2S `X-Tea-Fed-PubKey` binding on inbox, room messages pull, and Hub rooms list
 *    - Nonce replay (409), clock skew > 5m (401), plaintext injection (400), deep nesting (400), oversized body (413), per-IP rate limit (429)
 *    - Hub config self-loop & private-IP rejection
 *    - Reverse-proxy subpath canonical `pathWithQuery` signature parity
 *    - `Relay.close()` clean timer & handle teardown
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import { WebSocket } from "ws";
import {
  TEA_FEDERATION_HEADERS,
  TEA_INVITE_MIN_TTL_MS,
  TeaHouseEngine,
  generateTeaFederationKeyPair,
  generateTeaFederationNonce,
  generateTeaIdentityKeys,
  generateTeaInviteHandshakeKey,
  generateTeaVaultSyncKey,
  computeTeaInviteHandshakeMac,
  parseTeaInviteLinkWithRelay,
  signTeaFederationAcceptProof,
  signTeaFederationDelegation,
  signTeaFederationHubInviteProof,
  signTeaFederationRequest,
  type TeaIncomingServerFrame,
  type TeaTransport,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  assertNoForbiddenPlaintextFields,
  federationFetchJson,
  validateFederationRelayUrl,
} from "../src/teaFederation.ts";

function makeRelayHttpTransport(baseUrl: string, token: string): TeaTransport {
  return {
    async request<T>(reqPath: string, opts?: { method?: string; body?: unknown }): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const res = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      } & T;
      if (!res.ok) {
        const err = new Error(json.error?.message ?? `HTTP ${res.status}`) as Error & {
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

async function openViewerWs(
  baseUrl: string,
  token: string,
  onTeaFrame: (frame: TeaIncomingServerFrame) => void,
): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/v1/ws?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    ws.on("message", (data) => {
      try {
        const frame = JSON.parse(data.toString()) as { type?: string };
        if (frame.type === "welcome") finish();
        if (
          frame.type === "tea_message" ||
          frame.type === "tea_room_update" ||
          frame.type === "tea_event"
        ) {
          onTeaFrame(frame as TeaIncomingServerFrame);
        }
      } catch {
        // ignore
      }
    });
    ws.on("error", (e) => finish(e instanceof Error ? e : new Error(String(e))));
    ws.on("close", () => finish(new Error("ws closed before welcome")));
  });
  return ws;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function startTestRelay(opts: {
  dir: string;
  name: string;
  mode: "public" | "nat" | "prod";
  federationPullCooldownMs?: number;
  federationActivePollIntervalMs?: number;
  federationRateLimitMax?: number;
}): Promise<{ relay: Relay; port: number; baseUrl: string; dbPath: string }> {
  const dbPath = path.join(opts.dir, `${opts.name}.db`);
  const relay = new Relay({
    dbPath,
    adminToken: `admin-token-${opts.name}-1234567890`,
    log: () => {},
    releasePollIntervalMs: 0,
    federationAllowLoopback: opts.mode !== "prod",
    ...(opts.mode === "nat" ? { publicUrl: "" } : {}),
    ...(opts.federationPullCooldownMs !== undefined
      ? { federationPullCooldownMs: opts.federationPullCooldownMs }
      : {}),
    ...(opts.federationActivePollIntervalMs !== undefined
      ? { federationActivePollIntervalMs: opts.federationActivePollIntervalMs }
      : {}),
    ...(opts.federationRateLimitMax !== undefined
      ? { federationRateLimitMax: opts.federationRateLimitMax }
      : {}),
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  if (opts.mode === "public") {
    relay.setPublicUrl(baseUrl);
  }
  return { relay, port, baseUrl, dbPath };
}

function assertDbContainsZeroSecrets(dbPath: string, secrets: readonly string[], label: string): void {
  const raw = readFileSync(dbPath);
  for (const s of secrets) {
    assert.equal(raw.includes(Buffer.from(s, "utf8")), false, `${label} SQLite leaked secret: ${s}`);
  }
}

describe("P0 Track 1 Relay: Cross-Relay Zero-Knowledge E2EE Federation (All 5 Topologies & Security)", () => {
  test("1. Public Relay A <-> Public Relay B: landing page ?relay=, DM E2EE real-time WS & 0 plaintext/keys in both DBs", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-pub-pub-"));
    const nodeA = await startTestRelay({ dir, name: "relay-a", mode: "public" });
    const nodeB = await startTestRelay({ dir, name: "relay-b", mode: "public" });
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await nodeA.relay.close();
      await nodeB.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const aliceDev = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alice Mac" });
    const bobDev = nodeB.relay.store.createDevice({ kind: "viewer", name: "Bob iPhone" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, aliceDev.token),
      deviceId: aliceDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "林溪 · Alice",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeB.baseUrl, bobDev.token),
      deviceId: bobDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "星野 · Bob",
      universalInviteBaseUrl: nodeB.baseUrl,
    });

    await alice.init();
    await bob.init();
    sockets.push(
      await openViewerWs(nodeA.baseUrl, aliceDev.token, (f) => {
        void alice.handleServerFrame(f);
      }),
      await openViewerWs(nodeB.baseUrl, bobDev.token, (f) => {
        void bob.handleServerFrame(f);
      }),
    );

    // Alice creates DM invite on Relay A -> universal link carries Relay A origin
    const inv = await alice.createInvite("dm");
    assert.equal(inv.invite.localOnlyWarning, undefined, "Public Relay must NOT emit localOnlyWarning");
    const parsedInv = parseTeaInviteLinkWithRelay(inv.url);
    assert.equal(parsedInv?.relayBaseUrl, nodeA.baseUrl);

    // Landing page HTML carries ?relay=<RelayA> in deepBase and NEVER contains #k= secret
    const landingRes = await fetch(`${nodeA.baseUrl}/tea/invite/${encodeURIComponent(inv.invite.token)}`);
    assert.equal(landingRes.status, 200);
    const landingHtml = await landingRes.text();
    assert.ok(
      landingHtml.includes(`herdrpocket://tea/invite/${encodeURIComponent(inv.invite.token)}?relay=${encodeURIComponent(nodeA.baseUrl)}`),
      "Landing page deepBase must embed ?relay=<origin>",
    );
    assert.equal(landingHtml.includes(inv.handshakeKey), false, "Landing HTML must NEVER leak #k= secret");

    // Bob previews via deep link carrying ?relay= -> tampered #k= MUST fail closed BEFORE consuming!
    const deepLinkFromLanding = `herdrpocket://tea/invite/${encodeURIComponent(inv.invite.token)}?relay=${encodeURIComponent(nodeA.baseUrl)}#k=${inv.handshakeKey}`;
    const tamperedDeepLink = deepLinkFromLanding.replace(/#k=.*$/, "#k=TAMPERED_SECRET_KEY_9999");
    await assert.rejects(() => bob.previewInvite(tamperedDeepLink), /校验失败/);
    await assert.rejects(() => bob.acceptInvite(tamperedDeepLink), /校验失败/);

    const preview = await bob.previewInvite(deepLinkFromLanding);
    assert.equal(preview.preview.creator.displayName, "林溪 · Alice");
    assert.equal(preview.preview.homeRelayUrl, nodeA.baseUrl);

    const accepted = await bob.acceptInvite(deepLinkFromLanding);
    assert.equal(accepted.peer.displayName, "林溪 · Alice");
    const dmRoomId = accepted.room.id;

    // Wait for Alice to receive live room update over WS
    await waitUntil(() => alice.getSnapshot().rooms.some((r) => r.id === dmRoomId), 4_000, "Alice room sync");

    // Real-time bidirectional E2EE messaging over WS
    const secretFromAlice = "ALICE_CROSS_RELAY_SECRET_991122";
    const secretFromBob = "BOB_CROSS_RELAY_REPLY_778899";

    await alice.sendMessage(dmRoomId, secretFromAlice);
    await waitUntil(
      () => (bob.getSnapshot().messagesByRoom[dmRoomId] ?? []).some((m) => m.verified && m.text === secretFromAlice),
      4_000,
      "Bob live WS receive",
    );

    await bob.sendMessage(dmRoomId, secretFromBob);
    await waitUntil(
      () => (alice.getSnapshot().messagesByRoom[dmRoomId] ?? []).some((m) => m.verified && m.text === secretFromBob),
      4_000,
      "Alice live WS receive",
    );

    // Zero plaintext & zero private keys in BOTH Relay SQLite databases
    const fedKeyA = nodeA.relay.tea.getOrCreateFederationKeyPair();
    const fedKeyB = nodeB.relay.tea.getOrCreateFederationKeyPair();
    assertDbContainsZeroSecrets(
      nodeA.dbPath,
      [secretFromAlice, secretFromBob, inv.handshakeKey, fedKeyA.signPrivateKey],
      "Relay A",
    );
    assertDbContainsZeroSecrets(
      nodeB.dbPath,
      [secretFromAlice, secretFromBob, inv.handshakeKey, fedKeyB.signPrivateKey],
      "Relay B",
    );
  });

  test("2. Public Relay A <-> Local/NAT Relay B (publicBaseUrl=''): outbound push + authenticated NAT pull catch-up", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-pub-nat-"));
    const nodeA = await startTestRelay({ dir, name: "pub-a", mode: "public" });
    const nodeB = await startTestRelay({
      dir,
      name: "nat-b",
      mode: "nat",
      federationPullCooldownMs: 50,
      federationActivePollIntervalMs: 120,
    });
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await nodeA.relay.close();
      await nodeB.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const aliceDev = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alice VPS" });
    const bobDev = nodeB.relay.store.createDevice({ kind: "viewer", name: "Bob Laptop NAT" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, aliceDev.token),
      deviceId: aliceDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "公网 Alice",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeB.baseUrl, bobDev.token),
      deviceId: bobDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "内网 Bob",
      universalInviteBaseUrl: nodeB.baseUrl,
    });

    await alice.init();
    await bob.init();

    // Verify Relay B reports itself as NAT/local
    const localInfoB = await bob.getFederationLocalInfo(true);
    assert.equal(localInfoB?.isLocalOrPrivate, true);
    assert.equal(localInfoB?.publicBaseUrl, "");

    sockets.push(
      await openViewerWs(nodeA.baseUrl, aliceDev.token, (f) => {
        void alice.handleServerFrame(f);
      }),
      await openViewerWs(nodeB.baseUrl, bobDev.token, (f) => {
        void bob.handleServerFrame(f);
      }),
    );

    const inv = await alice.createInvite("dm");
    const accepted = await bob.acceptInvite(inv.url);
    const roomId = accepted.room.id;
    await waitUntil(() => alice.getSnapshot().rooms.some((r) => r.id === roomId), 4_000, "Alice sees NAT Bob");

    // Bob (behind NAT) sends message -> outbound push straight to Relay A
    const bobMsg = "NAT_BOB_OUTBOUND_PUSH_1122";
    await bob.sendMessage(roomId, bobMsg);
    await waitUntil(
      () => (alice.getSnapshot().messagesByRoom[roomId] ?? []).some((m) => m.verified && m.text === bobMsg),
      4_000,
      "Alice receives Bob NAT push",
    );

    // Alice replies on Relay A (cannot push inbound to NAT Relay B) -> Bob's active-viewer poll catches up!
    const aliceReply1 = "PUBLIC_ALICE_REPLY_FOR_NAT_PULL_3344";
    await alice.sendMessage(roomId, aliceReply1);
    await waitUntil(
      () => (bob.getSnapshot().messagesByRoom[roomId] ?? []).some((m) => m.verified && m.text === aliceReply1),
      4_000,
      "NAT Bob receives Alice reply via outbound pull",
    );

    // Ensure zero duplicate messages after manual syncAll()
    await bob.syncAll();
    const bobMsgs = bob.getSnapshot().messagesByRoom[roomId] ?? [];
    assert.equal(bobMsgs.filter((m) => m.text === bobMsg).length, 1);
    assert.equal(bobMsgs.filter((m) => m.text === aliceReply1).length, 1);
  });

  test("3. 3-Node Dual Local/NAT A <-> Public Zero-Knowledge Hub C <-> Local/NAT B (DM + Group + 0 plaintext in all 3 DBs)", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-3node-hub-"));
    const hub = await startTestRelay({ dir, name: "hub-c", mode: "public" });
    const natA = await startTestRelay({
      dir,
      name: "nat-a",
      mode: "nat",
      federationPullCooldownMs: 50,
      federationActivePollIntervalMs: 120,
    });
    const natB = await startTestRelay({
      dir,
      name: "nat-b",
      mode: "nat",
      federationPullCooldownMs: 50,
      federationActivePollIntervalMs: 120,
    });
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await natA.relay.close();
      await natB.relay.close();
      await hub.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const aliceDev = natA.relay.store.createDevice({ kind: "viewer", name: "Alice Local Mac" });
    const bobDev = natB.relay.store.createDevice({ kind: "viewer", name: "Bob Local Win" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(natA.baseUrl, aliceDev.token),
      deviceId: aliceDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "本地 Alice",
      universalInviteBaseUrl: natA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(natB.baseUrl, bobDev.token),
      deviceId: bobDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "本地 Bob",
      universalInviteBaseUrl: natB.baseUrl,
    });

    await alice.init();
    await bob.init();
    sockets.push(
      await openViewerWs(natA.baseUrl, aliceDev.token, (f) => {
        void alice.handleServerFrame(f);
      }),
      await openViewerWs(natB.baseUrl, bobDev.token, (f) => {
        void bob.handleServerFrame(f);
      }),
    );

    // Without Hub configured, creating invite on local/NAT Relay A emits localOnlyWarning: true
    const localOnlyInv = await alice.createInvite("dm");
    assert.equal(localOnlyInv.invite.localOnlyWarning, true, "Local Relay without Hub must set localOnlyWarning");
    assert.equal(localOnlyInv.invite.hubRelayUrl, undefined);

    // Configure Public Hub C on local Relay A via PUT /v1/tea/federation/config
    const cfg = await alice.setFederationHubUrl(hub.baseUrl);
    assert.equal(cfg.federationHubUrl, hub.baseUrl);
    assert.equal(cfg.isLocalOrPrivate, true);

    // Now creating a DM invite transparently publishes through Hub C!
    const hubDmInv = await alice.createInvite("dm");
    assert.equal(hubDmInv.invite.localOnlyWarning, undefined);
    assert.equal(hubDmInv.invite.hubRelayUrl, hub.baseUrl);
    assert.ok(hubDmInv.url.startsWith(`${hub.baseUrl}/tea/invite/`));

    // Bob (on separate Local/NAT Relay B!) previews & accepts Alice's Hub invite
    const bobPreview = await bob.previewInvite(hubDmInv.url);
    assert.equal(bobPreview.preview.creator.displayName, "本地 Alice");
    const bobAccepted = await bob.acceptInvite(hubDmInv.url);
    const dmRoomId = bobAccepted.room.id;

    // Alice's Local/NAT Relay A automatically discovers Bob & DM room via Hub C!
    await waitUntil(() => alice.getSnapshot().rooms.some((r) => r.id === dmRoomId), 4_000, "NAT Alice discovers Hub DM room");

    const dmFromAlice = "DUAL_NAT_ALICE_DM_SECRET_5566";
    const dmFromBob = "DUAL_NAT_BOB_DM_SECRET_7788";
    await alice.sendMessage(dmRoomId, dmFromAlice);
    await waitUntil(
      () => (bob.getSnapshot().messagesByRoom[dmRoomId] ?? []).some((m) => m.verified && m.text === dmFromAlice),
      4_000,
      "NAT Bob receives NAT Alice DM via Hub",
    );
    await bob.sendMessage(dmRoomId, dmFromBob);
    await waitUntil(
      () => (alice.getSnapshot().messagesByRoom[dmRoomId] ?? []).some((m) => m.verified && m.text === dmFromBob),
      4_000,
      "NAT Alice receives NAT Bob DM via Hub",
    );

    // 3-Node Group Room over Hub C!
    const grp = await alice.createGroup("双本地研发茶桌", []);
    const hubGrpInv = await alice.createInvite("group", grp.id);
    assert.equal(hubGrpInv.invite.hubRelayUrl, hub.baseUrl);

    await bob.acceptInvite(hubGrpInv.url);
    await waitUntil(
      () => (alice.getSnapshot().rooms.find((r) => r.id === grp.id)?.members.length ?? 0) >= 2,
      4_000,
      "NAT Alice sees NAT Bob join Hub group",
    );

    const grpFromAlice = "DUAL_NAT_GROUP_ALICE_9900";
    const grpFromBob = "DUAL_NAT_GROUP_BOB_1100";
    await alice.sendMessage(grp.id, grpFromAlice);
    await waitUntil(
      () => (bob.getSnapshot().messagesByRoom[grp.id] ?? []).some((m) => m.verified && m.text === grpFromAlice),
      4_000,
      "NAT Bob decrypts NAT Alice group message via Hub",
    );
    await bob.sendMessage(grp.id, grpFromBob);
    await waitUntil(
      () => (alice.getSnapshot().messagesByRoom[grp.id] ?? []).some((m) => m.verified && m.text === grpFromBob),
      4_000,
      "NAT Alice decrypts NAT Bob group message via Hub",
    );

    // ZERO plaintext AND ZERO #k= in ALL THREE SQLite databases (Relay A, Relay B, Hub C)!
    const allSecrets = [dmFromAlice, dmFromBob, grpFromAlice, grpFromBob, hubDmInv.handshakeKey, hubGrpInv.handshakeKey];
    assertDbContainsZeroSecrets(natA.dbPath, allSecrets, "NAT Relay A");
    assertDbContainsZeroSecrets(natB.dbPath, allSecrets, "NAT Relay B");
    assertDbContainsZeroSecrets(hub.dbPath, allSecrets, "Public Hub C");
  });

  test("4. Direct Cross-Relay Group Tea Table (Public A <-> Public B): Sender Key exchange & live group E2EE", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-group-"));
    const nodeA = await startTestRelay({ dir, name: "grp-a", mode: "public" });
    const nodeB = await startTestRelay({ dir, name: "grp-b", mode: "public" });
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await nodeA.relay.close();
      await nodeB.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const aliceDev = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alice PC" });
    const bobDev = nodeB.relay.store.createDevice({ kind: "viewer", name: "Bob PC" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, aliceDev.token),
      deviceId: aliceDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "群主 Alice",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeB.baseUrl, bobDev.token),
      deviceId: bobDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "群友 Bob",
      universalInviteBaseUrl: nodeB.baseUrl,
    });
    await alice.init();
    await bob.init();
    sockets.push(
      await openViewerWs(nodeA.baseUrl, aliceDev.token, (f) => {
        void alice.handleServerFrame(f);
      }),
      await openViewerWs(nodeB.baseUrl, bobDev.token, (f) => {
        void bob.handleServerFrame(f);
      }),
    );

    const group = await alice.createGroup("跨中继周末茶桌", []);
    const grpInv = await alice.createInvite("group", group.id);
    const bobJoined = await bob.acceptInvite(grpInv.url);
    assert.equal(bobJoined.room.id, group.id);

    await waitUntil(
      () => (alice.getSnapshot().rooms.find((r) => r.id === group.id)?.members.length ?? 0) === 2,
      4_000,
      "Alice sees Bob in group",
    );

    const m1 = "CROSS_GROUP_ALICE_MSG_4242";
    const m2 = "CROSS_GROUP_BOB_MSG_8484";
    await alice.sendMessage(group.id, m1);
    await waitUntil(
      () => (bob.getSnapshot().messagesByRoom[group.id] ?? []).some((m) => m.verified && m.text === m1),
      4_000,
      "Bob decrypts Alice cross-relay group msg",
    );
    await bob.sendMessage(group.id, m2);
    await waitUntil(
      () => (alice.getSnapshot().messagesByRoom[group.id] ?? []).some((m) => m.verified && m.text === m2),
      4_000,
      "Alice decrypts Bob cross-relay group msg",
    );

    assertDbContainsZeroSecrets(nodeA.dbPath, [m1, m2], "Group Relay A");
    assertDbContainsZeroSecrets(nodeB.dbPath, [m1, m2], "Group Relay B");
  });

  test("5. 16-Way Concurrent Cross-Relay CAS Race: strictly 1 winner and 15 get 410", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-cas-race-"));
    const nodeA = await startTestRelay({ dir, name: "cas-a", mode: "public" });
    const nodeB = await startTestRelay({ dir, name: "cas-b", mode: "public" });
    t.after(async () => {
      await nodeA.relay.close();
      await nodeB.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const aliceDev = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alice CAS" });
    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, aliceDev.token),
      deviceId: aliceDev.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alice CAS",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    await alice.init();
    const inv = await alice.createInvite("dm");

    // 16 distinct remote acceptors concurrently racing on Relay A's single-use S2S accept endpoint
    const relayBKeys = nodeB.relay.tea.getOrCreateFederationKeyPair();
    const attempts = Array.from({ length: 16 }, (_, idx) => {
      const k = generateTeaIdentityKeys();
      const ts = Date.now();
      const nonce = generateTeaFederationNonce();
      const acceptProof = signTeaFederationAcceptProof({
        signPrivateKey: k.signPrivateKey,
        token: inv.invite.token,
        originRelayUrl: nodeA.baseUrl,
        acceptor: { identityId: k.identityId, signPublicKey: k.signPublicKey, dhPublicKey: k.dhPublicKey },
        acceptorRelayUrl: nodeB.baseUrl,
        timestampMs: ts,
        nonce,
      });
      const delegationCert = signTeaFederationDelegation({
        identityId: k.identityId,
        signPublicKey: k.signPublicKey,
        signPrivateKey: k.signPrivateKey,
        relayFedSignPublicKey: relayBKeys.signPublicKey,
        homeRelayUrl: nodeB.baseUrl,
        issuedAt: ts,
      });
      const bodyRaw = JSON.stringify({
        acceptor: {
          identityId: k.identityId,
          displayName: `Contender ${idx}`,
          signPublicKey: k.signPublicKey,
          dhPublicKey: k.dhPublicKey,
        },
        acceptProof,
        delegationCert,
        acceptorRelayUrl: nodeB.baseUrl,
        timestampMs: ts,
        nonce,
      });
      const reqPath = `/v1/tea/federation/invites/${encodeURIComponent(inv.invite.token)}/accept`;
      const reqNonce = generateTeaFederationNonce();
      const reqSig = signTeaFederationRequest({
        signPrivateKey: relayBKeys.signPrivateKey,
        method: "POST",
        pathWithQuery: reqPath,
        bodyRaw,
        timestampMs: ts,
        nonce: reqNonce,
      });
      return fetch(`${nodeA.baseUrl}${reqPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TEA_FEDERATION_HEADERS.pubKey]: relayBKeys.signPublicKey,
          [TEA_FEDERATION_HEADERS.timestamp]: String(ts),
          [TEA_FEDERATION_HEADERS.nonce]: reqNonce,
          [TEA_FEDERATION_HEADERS.signature]: reqSig,
        },
        body: bodyRaw,
      }).then((r) => r.status);
    });

    const statuses = await Promise.all(attempts);
    assert.equal(statuses.filter((s) => s === 200).length, 1, `Expected strictly 1 winner, got: ${JSON.stringify(statuses)}`);
    assert.equal(statuses.filter((s) => s === 410).length, 15, `Expected strictly 15 HTTP 410 losers, got: ${JSON.stringify(statuses)}`);
  });

  test("6. Adversarial Security Suite: SSRF, Redirect, Auth Binding, Replay, Skew, Plaintext, Depth, Oversize, Rate Limit, Subpath & Hub Config", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-sec-"));
    const nodeProd = await startTestRelay({ dir, name: "prod-guard", mode: "prod", federationRateLimitMax: 25 });
    const nodeA = await startTestRelay({ dir, name: "sec-a", mode: "public", federationRateLimitMax: 120 });

    // Local redirect server trying to redirect to loopback (SSRF redirect bypass test)
    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: `${nodeA.baseUrl}/v1/tea/federation/info` });
      res.end();
    });
    const redirectPort = await new Promise<number>((resolve) => {
      redirectServer.listen(0, "127.0.0.1", () => {
        const addr = redirectServer.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    // Reverse-proxy subpath simulator: strips `/pocket` prefix before forwarding to nodeA
    const proxyServer = createServer(async (req, res) => {
      const stripped = (req.url ?? "/").replace(/^\/pocket(?=\/|$)/, "") || "/";
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyBuf = Buffer.concat(chunks);
      const upstream = await fetch(`${nodeA.baseUrl}${stripped}`, {
        method: req.method,
        headers: {
          ...(req.headers["content-type"] ? { "content-type": String(req.headers["content-type"]) } : {}),
          ...(req.headers[TEA_FEDERATION_HEADERS.pubKey]
            ? { [TEA_FEDERATION_HEADERS.pubKey]: String(req.headers[TEA_FEDERATION_HEADERS.pubKey]) }
            : {}),
          ...(req.headers[TEA_FEDERATION_HEADERS.timestamp]
            ? { [TEA_FEDERATION_HEADERS.timestamp]: String(req.headers[TEA_FEDERATION_HEADERS.timestamp]) }
            : {}),
          ...(req.headers[TEA_FEDERATION_HEADERS.nonce]
            ? { [TEA_FEDERATION_HEADERS.nonce]: String(req.headers[TEA_FEDERATION_HEADERS.nonce]) }
            : {}),
          ...(req.headers[TEA_FEDERATION_HEADERS.signature]
            ? { [TEA_FEDERATION_HEADERS.signature]: String(req.headers[TEA_FEDERATION_HEADERS.signature]) }
            : {}),
        },
        ...(bodyBuf.length > 0 ? { body: bodyBuf } : {}),
      });
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(await upstream.text());
    });
    const proxyPort = await new Promise<number>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", () => {
        const addr = proxyServer.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    t.after(async () => {
      await new Promise<void>((r) => redirectServer.close(() => r()));
      await new Promise<void>((r) => proxyServer.close(() => r()));
      await nodeProd.relay.close();
      await nodeA.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // A. Production SSRF Matrix (allowLoopbackForTest: false)
    const blockedUrls = [
      "http://127.0.0.1:7420",
      "https://127.0.0.1:7420",
      "https://10.0.0.1",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.0.1",
      "https://192.168.1.1",
      "https://[::1]:7420",
      "https://[::ffff:127.0.0.1]:7420",
      "https://2130706433/",
      "https://localhost:7420",
      "https://user:pass@relay.example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://relay.example.com",
    ];
    for (const bad of blockedUrls) {
      await assert.rejects(
        () => validateFederationRelayUrl(bad, { allowLoopbackForTest: false }),
        `Prod validator MUST reject ${bad}`,
      );
    }

    // DNS mixed public + private IP MUST be rejected
    await assert.rejects(
      () =>
        validateFederationRelayUrl("https://mixed.example.com", {
          allowLoopbackForTest: false,
          lookup: async () => [
            { address: "203.0.113.10", family: 4 },
            { address: "10.0.0.5", family: 4 },
          ],
        }),
      /本机或内网/,
    );

    // HTTP 302 redirect MUST be blocked (redirect: "error")
    await assert.rejects(
      () =>
        federationFetchJson({
          targetRelayUrl: `http://127.0.0.1:${redirectPort}`,
          method: "GET",
          pathWithQuery: "/v1/tea/federation/info",
          allowLoopbackForTest: true,
        }),
      /无法连接到对方中继/,
    );

    // B. Actionable Chinese message when prod Relay receives localhost/private invite link
    const prodViewer = nodeProd.relay.store.createDevice({ kind: "viewer", name: "Prod Viewer" });
    const prodRes = await fetch(`${nodeProd.baseUrl}/v1/tea/invites/remote-preview`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${prodViewer.token}` },
      body: JSON.stringify({
        remoteRelayUrl: "http://127.0.0.1:7420",
        token: "t_local_unreachable_1234",
      }),
    });
    assert.equal(prodRes.status, 400);
    const prodErr = (await prodRes.json()) as { error?: { code?: string; message?: string } };
    assert.equal(prodErr.error?.code, "private_relay_unreachable");
    assert.match(prodErr.error?.message ?? "", /该邀请链接指向对方本机或内网地址/);

    // Hub config rejects private IP, unauthenticated, and self-loop
    const unauthCfg = await fetch(`${nodeProd.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ federationHubUrl: "https://hub.example.com" }),
    });
    assert.equal(unauthCfg.status, 401);

    const badHubRes = await fetch(`${nodeProd.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${prodViewer.token}` },
      body: JSON.stringify({ federationHubUrl: "http://127.0.0.1:7420" }),
    });
    assert.equal(badHubRes.status, 400);

    const selfViewerA = nodeA.relay.store.createDevice({ kind: "viewer", name: "Self Hub Tester" });
    const selfLoopRes = await fetch(`${nodeA.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${selfViewerA.token}` },
      body: JSON.stringify({ federationHubUrl: nodeA.baseUrl }),
    });
    assert.equal(selfLoopRes.status, 400);
    const selfLoopJson = (await selfLoopRes.json()) as { error?: { code?: string } };
    assert.equal(selfLoopJson.error?.code, "self_hub_forbidden");

    // C. Reverse-proxy subpath canonical pathWithQuery signing parity
    const aliceA = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, selfViewerA.token),
      deviceId: selfViewerA.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Subpath Alice",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    await aliceA.init();
    const bobKeys = generateTeaIdentityKeys();
    const bobFed = generateTeaFederationKeyPair();
    const tsNow = Date.now();
    const hubNonce = generateTeaFederationNonce();
    const handshakeKey = generateTeaInviteHandshakeKey();
    const handshakeMac = computeTeaInviteHandshakeMac(handshakeKey, {
      identityId: bobKeys.identityId,
      signPublicKey: bobKeys.signPublicKey,
      dhPublicKey: bobKeys.dhPublicKey,
      kind: "dm",
    });
    const hubCert = signTeaFederationDelegation({
      identityId: bobKeys.identityId,
      signPublicKey: bobKeys.signPublicKey,
      signPrivateKey: bobKeys.signPrivateKey,
      relayFedSignPublicKey: bobFed.signPublicKey,
      homeRelayUrl: "",
      issuedAt: tsNow,
    });
    const hubProof = signTeaFederationHubInviteProof({
      signPrivateKey: bobKeys.signPrivateKey,
      creatorIdentityId: bobKeys.identityId,
      kind: "dm",
      handshakeMac,
      ttlMs: 60_000,
      timestampMs: tsNow,
      nonce: hubNonce,
    });
    // Call through subpath proxy `http://127.0.0.1:<proxyPort>/pocket` -> signs canonical `/v1/tea/federation/hub/invites`!
    const subpathHubCreated = await federationFetchJson<{ token: string }>({
      targetRelayUrl: `http://127.0.0.1:${proxyPort}/pocket`,
      method: "POST",
      pathWithQuery: "/v1/tea/federation/hub/invites",
      body: {
        creator: {
          identityId: bobKeys.identityId,
          displayName: "Subpath Bob",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        kind: "dm",
        ttlMs: 60_000,
        handshakeMac,
        hubInviteProof: hubProof,
        delegationCert: hubCert,
        creatorHomeRelayUrl: "",
        timestampMs: tsNow,
        nonce: hubNonce,
      },
      signer: bobFed,
      allowLoopbackForTest: true,
    });
    assert.ok(subpathHubCreated.token.startsWith("t_"));

    // D. S2S Anti-Replay (409), Clock Skew (401), Plaintext Rejection (400), Deep Nesting (400), Oversize (413)
    const attackerFed = generateTeaFederationKeyPair();
    const signedRawPost = async (
      targetBase: string,
      reqPath: string,
      bodyRaw: string,
      opts: { signer: { signPublicKey: string; signPrivateKey: string }; ts?: number; nonce?: string },
    ) => {
      const ts = opts.ts ?? Date.now();
      const nonce = opts.nonce ?? generateTeaFederationNonce();
      const sig = signTeaFederationRequest({
        signPrivateKey: opts.signer.signPrivateKey,
        method: "POST",
        pathWithQuery: reqPath,
        bodyRaw,
        timestampMs: ts,
        nonce,
      });
      return fetch(`${targetBase}${reqPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TEA_FEDERATION_HEADERS.pubKey]: opts.signer.signPublicKey,
          [TEA_FEDERATION_HEADERS.timestamp]: String(ts),
          [TEA_FEDERATION_HEADERS.nonce]: nonce,
          [TEA_FEDERATION_HEADERS.signature]: sig,
        },
        body: bodyRaw,
      });
    };

    // Clock skew > 5 min -> 401
    const skewRes = await signedRawPost(nodeA.baseUrl, "/v1/tea/federation/inbox", JSON.stringify({ kind: "room_sync", roomId: "dm_x" }), {
      signer: attackerFed,
      ts: Date.now() - 10 * 60 * 1000,
    });
    assert.equal(skewRes.status, 401);

    // Nonce replay -> first request consumes nonce (fails 403 unauthorized), second with SAME nonce -> 409 fed_nonce_replay!
    const replayNonce = generateTeaFederationNonce();
    const replayTs = Date.now();
    const replayFirst = await signedRawPost(nodeA.baseUrl, "/v1/tea/federation/inbox", JSON.stringify({ kind: "room_sync", roomId: "dm_x" }), {
      signer: attackerFed,
      ts: replayTs,
      nonce: replayNonce,
    });
    assert.equal(replayFirst.status, 403);
    const replaySecond = await signedRawPost(nodeA.baseUrl, "/v1/tea/federation/inbox", JSON.stringify({ kind: "room_sync", roomId: "dm_x" }), {
      signer: attackerFed,
      ts: replayTs,
      nonce: replayNonce,
    });
    assert.equal(replaySecond.status, 409);

    // Plaintext field rejected with 400 plaintext_forbidden (both top-level and nested)
    const plainRes = await signedRawPost(
      nodeA.baseUrl,
      "/v1/tea/federation/inbox",
      JSON.stringify({ kind: "message", roomId: "dm_x", envelope: { text: "leaked plaintext" } }),
      { signer: attackerFed },
    );
    assert.equal(plainRes.status, 400);
    assert.equal(((await plainRes.json()) as { error?: { code?: string } }).error?.code, "plaintext_forbidden");

    // Deep nesting guard (fail-closed, zero bypass) + WeakSet cycle guard
    let deepObj: Record<string, unknown> = { text: "deep-hidden" };
    for (let i = 0; i < 16; i += 1) deepObj = { nested: deepObj };
    assert.throws(() => assertNoForbiddenPlaintextFields(deepObj), /嵌套层级过深/);
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    assert.doesNotThrow(() => assertNoForbiddenPlaintextFields(cyclic));

    const deepHttpRes = await signedRawPost(nodeA.baseUrl, "/v1/tea/federation/inbox", JSON.stringify(deepObj), {
      signer: attackerFed,
    });
    assert.equal(deepHttpRes.status, 400);

    // Oversized body (> 192 KiB) -> 413
    const hugeBody = JSON.stringify({ kind: "room_sync", roomId: "x".repeat(210 * 1024) });
    const oversizeRes = await signedRawPost(nodeA.baseUrl, "/v1/tea/federation/inbox", hugeBody, {
      signer: attackerFed,
    });
    assert.equal(oversizeRes.status, 413);

    // E. Forged acceptProof, forged delegationCert, forged Hub invite proof & unauthorized S2S room access -> 403
    const freshInvA = await aliceA.createInvite("dm");
    const acceptPathA = `/v1/tea/federation/invites/${encodeURIComponent(freshInvA.invite.token)}/accept`;
    const fakeAcceptTs = Date.now();
    const fakeAcceptNonce = generateTeaFederationNonce();
    // Forged acceptProof (signed by wrong private key)
    const forgedAcceptProof = signTeaFederationAcceptProof({
      signPrivateKey: generateTeaIdentityKeys().signPrivateKey,
      token: freshInvA.invite.token,
      originRelayUrl: nodeA.baseUrl,
      acceptor: { identityId: bobKeys.identityId, signPublicKey: bobKeys.signPublicKey, dhPublicKey: bobKeys.dhPublicKey },
      acceptorRelayUrl: "",
      timestampMs: fakeAcceptTs,
      nonce: fakeAcceptNonce,
    });
    const forgedAcceptRes = await signedRawPost(
      nodeA.baseUrl,
      acceptPathA,
      JSON.stringify({
        acceptor: {
          identityId: bobKeys.identityId,
          displayName: "Forged Bob",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        acceptProof: forgedAcceptProof,
        delegationCert: hubCert,
        acceptorRelayUrl: "",
        timestampMs: fakeAcceptTs,
        nonce: fakeAcceptNonce,
      }),
      { signer: bobFed },
    );
    assert.equal(forgedAcceptRes.status, 403);

    // Mismatched delegationCert (cert authorizes bobFed, but S2S request signed by attackerFed)
    const validAcceptProof = signTeaFederationAcceptProof({
      signPrivateKey: bobKeys.signPrivateKey,
      token: freshInvA.invite.token,
      originRelayUrl: nodeA.baseUrl,
      acceptor: { identityId: bobKeys.identityId, signPublicKey: bobKeys.signPublicKey, dhPublicKey: bobKeys.dhPublicKey },
      acceptorRelayUrl: "",
      timestampMs: fakeAcceptTs,
      nonce: fakeAcceptNonce,
    });
    const mismatchedDelegRes = await signedRawPost(
      nodeA.baseUrl,
      acceptPathA,
      JSON.stringify({
        acceptor: {
          identityId: bobKeys.identityId,
          displayName: "Replay Cert Bob",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        acceptProof: validAcceptProof,
        delegationCert: hubCert,
        acceptorRelayUrl: "",
        timestampMs: fakeAcceptTs,
        nonce: fakeAcceptNonce,
      }),
      { signer: attackerFed },
    );
    assert.equal(mismatchedDelegRes.status, 403);

    // Now legitimately accept freshInvA with bobFed so a real DM room exists on nodeA,
    // then verify attackerFed CANNOT pull messages from that real room!
    const legitAcceptRes = await signedRawPost(
      nodeA.baseUrl,
      acceptPathA,
      JSON.stringify({
        acceptor: {
          identityId: bobKeys.identityId,
          displayName: "Legit Bob",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        acceptProof: validAcceptProof,
        delegationCert: hubCert,
        acceptorRelayUrl: "",
        timestampMs: fakeAcceptTs,
        nonce: fakeAcceptNonce,
      }),
      { signer: bobFed },
    );
    assert.equal(legitAcceptRes.status, 200);
    const legitAccepted = (await legitAcceptRes.json()) as { room: { id: string } };
    const realRoomPullQuery = `/v1/tea/federation/rooms/${encodeURIComponent(legitAccepted.room.id)}/messages?sinceSeq=0&limit=50&memberIdentityId=${encodeURIComponent(bobKeys.identityId)}`;
    const stealTs = Date.now();
    const stealNonce = generateTeaFederationNonce();
    const stealSig = signTeaFederationRequest({
      signPrivateKey: attackerFed.signPrivateKey,
      method: "GET",
      pathWithQuery: realRoomPullQuery,
      bodyRaw: "",
      timestampMs: stealTs,
      nonce: stealNonce,
    });
    const stealPullRes = await fetch(`${nodeA.baseUrl}${realRoomPullQuery}`, {
      method: "GET",
      headers: {
        [TEA_FEDERATION_HEADERS.pubKey]: attackerFed.signPublicKey,
        [TEA_FEDERATION_HEADERS.timestamp]: String(stealTs),
        [TEA_FEDERATION_HEADERS.nonce]: stealNonce,
        [TEA_FEDERATION_HEADERS.signature]: stealSig,
      },
    });
    assert.equal(stealPullRes.status, 403, "Unauthorized Relay key MUST be rejected when pulling room messages");

    const forgedHubProof = signTeaFederationHubInviteProof({
      signPrivateKey: generateTeaIdentityKeys().signPrivateKey,
      creatorIdentityId: bobKeys.identityId,
      kind: "dm",
      handshakeMac,
      ttlMs: 60_000,
      timestampMs: tsNow,
      nonce: generateTeaFederationNonce(),
    });
    const forgedHubRes = await signedRawPost(
      nodeA.baseUrl,
      "/v1/tea/federation/hub/invites",
      JSON.stringify({
        creator: {
          identityId: bobKeys.identityId,
          displayName: "Spoof Bob",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        kind: "dm",
        ttlMs: 60_000,
        handshakeMac,
        hubInviteProof: forgedHubProof,
        delegationCert: hubCert,
        creatorHomeRelayUrl: "",
        timestampMs: tsNow,
        nonce: generateTeaFederationNonce(),
      }),
      { signer: bobFed },
    );
    assert.equal(forgedHubRes.status, 403);

    // Attacker Relay key trying to list Bob's Hub rooms -> 403 fed_unauthorized!
    const roomQuery = `/v1/tea/federation/rooms?memberIdentityId=${encodeURIComponent(bobKeys.identityId)}`;
    const unauthRoomsTs = Date.now();
    const unauthRoomsNonce = generateTeaFederationNonce();
    const unauthRoomsSig = signTeaFederationRequest({
      signPrivateKey: attackerFed.signPrivateKey,
      method: "GET",
      pathWithQuery: roomQuery,
      bodyRaw: "",
      timestampMs: unauthRoomsTs,
      nonce: unauthRoomsNonce,
    });
    const unauthRoomsRes = await fetch(`${nodeA.baseUrl}${roomQuery}`, {
      method: "GET",
      headers: {
        [TEA_FEDERATION_HEADERS.pubKey]: attackerFed.signPublicKey,
        [TEA_FEDERATION_HEADERS.timestamp]: String(unauthRoomsTs),
        [TEA_FEDERATION_HEADERS.nonce]: unauthRoomsNonce,
        [TEA_FEDERATION_HEADERS.signature]: unauthRoomsSig,
      },
    });
    assert.equal(unauthRoomsRes.status, 403);

    // F. Per-IP Rate Limit on /v1/tea/federation/* (nodeProd configured with cap=25)
    let saw429 = false;
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${nodeProd.baseUrl}/v1/tea/federation/info`);
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, "Expected per-IP rate limiter to return HTTP 429");
  });

  test("7. P1-1 Regression: Client hubInviteProof & acceptProof Enforce Timestamp Skew (401) & Atomic Nonce Replay (409)", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-p1-replay-"));
    const nodeHub = await startTestRelay({ dir, name: "p1-hub", mode: "public" });
    t.after(async () => {
      await nodeHub.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const signedPost = async (
      reqPath: string,
      bodyObj: Record<string, unknown>,
      signer: { signPublicKey: string; signPrivateKey: string },
    ) => {
      const bodyRaw = JSON.stringify(bodyObj);
      const outerTs = Date.now();
      const outerNonce = generateTeaFederationNonce();
      const outerSig = signTeaFederationRequest({
        signPrivateKey: signer.signPrivateKey,
        method: "POST",
        pathWithQuery: reqPath,
        bodyRaw,
        timestampMs: outerTs,
        nonce: outerNonce,
      });
      return fetch(`${nodeHub.baseUrl}${reqPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TEA_FEDERATION_HEADERS.pubKey]: signer.signPublicKey,
          [TEA_FEDERATION_HEADERS.timestamp]: String(outerTs),
          [TEA_FEDERATION_HEADERS.nonce]: outerNonce,
          [TEA_FEDERATION_HEADERS.signature]: outerSig,
        },
        body: bodyRaw,
      });
    };

    const aliceKeys = generateTeaIdentityKeys();
    const bobKeys = generateTeaIdentityKeys();
    const relayAFed = generateTeaFederationKeyPair();
    const relayBFed = generateTeaFederationKeyPair();
    const now = Date.now();
    const hk = generateTeaInviteHandshakeKey();
    const hmac = computeTeaInviteHandshakeMac(hk, {
      identityId: aliceKeys.identityId,
      signPublicKey: aliceKeys.signPublicKey,
      dhPublicKey: aliceKeys.dhPublicKey,
      kind: "dm",
    });
    const aliceCert = signTeaFederationDelegation({
      identityId: aliceKeys.identityId,
      signPublicKey: aliceKeys.signPublicKey,
      signPrivateKey: aliceKeys.signPrivateKey,
      relayFedSignPublicKey: relayAFed.signPublicKey,
      homeRelayUrl: "",
      issuedAt: now,
    });
    const bobCert = signTeaFederationDelegation({
      identityId: bobKeys.identityId,
      signPublicKey: bobKeys.signPublicKey,
      signPrivateKey: bobKeys.signPrivateKey,
      relayFedSignPublicKey: relayBFed.signPublicKey,
      homeRelayUrl: "",
      issuedAt: now,
    });

    // 1. Stale 24h-old hubInviteProof with fresh outer S2S headers -> 401 fed_clock_skew
    const stale24hTs = now - 24 * 60 * 60 * 1000;
    const staleHubNonce = generateTeaFederationNonce();
    const staleHubProof = signTeaFederationHubInviteProof({
      signPrivateKey: aliceKeys.signPrivateKey,
      creatorIdentityId: aliceKeys.identityId,
      kind: "dm",
      handshakeMac: hmac,
      ttlMs: 60_000,
      timestampMs: stale24hTs,
      nonce: staleHubNonce,
    });
    const staleHubRes = await signedPost(
      "/v1/tea/federation/hub/invites",
      {
        creator: {
          identityId: aliceKeys.identityId,
          displayName: "Alice Replay Guard",
          signPublicKey: aliceKeys.signPublicKey,
          dhPublicKey: aliceKeys.dhPublicKey,
        },
        kind: "dm",
        ttlMs: 60_000,
        handshakeMac: hmac,
        hubInviteProof: staleHubProof,
        delegationCert: aliceCert,
        creatorHomeRelayUrl: "",
        timestampMs: stale24hTs,
        nonce: staleHubNonce,
      },
      relayAFed,
    );
    assert.equal(staleHubRes.status, 401);
    assert.equal(((await staleHubRes.json()) as { error?: { code?: string } }).error?.code, "fed_clock_skew");

    // 2. Replayed hubInviteProof nonce with fresh outer S2S headers -> first 200, second 409 fed_nonce_replay!
    const freshHubNonce = generateTeaFederationNonce();
    const freshHubProof = signTeaFederationHubInviteProof({
      signPrivateKey: aliceKeys.signPrivateKey,
      creatorIdentityId: aliceKeys.identityId,
      kind: "dm",
      handshakeMac: hmac,
      ttlMs: 60_000,
      timestampMs: now,
      nonce: freshHubNonce,
    });
    const hubPayload = {
      creator: {
        identityId: aliceKeys.identityId,
        displayName: "Alice Replay Guard",
        signPublicKey: aliceKeys.signPublicKey,
        dhPublicKey: aliceKeys.dhPublicKey,
      },
      kind: "dm",
      ttlMs: 60_000,
      handshakeMac: hmac,
      hubInviteProof: freshHubProof,
      delegationCert: aliceCert,
      creatorHomeRelayUrl: "",
      timestampMs: now,
      nonce: freshHubNonce,
    };
    const hubFirst = await signedPost("/v1/tea/federation/hub/invites", hubPayload, relayAFed);
    assert.equal(hubFirst.status, 200);
    const createdInv = (await hubFirst.json()) as { token: string };
    assert.ok(createdInv.token.startsWith("t_"));

    const hubReplay = await signedPost("/v1/tea/federation/hub/invites", hubPayload, relayAFed);
    assert.equal(hubReplay.status, 409, "Replaying hubInviteProof nonce with fresh outer S2S headers MUST return 409");
    assert.equal(((await hubReplay.json()) as { error?: { code?: string } }).error?.code, "fed_nonce_replay");

    // 3. Stale 24h-old acceptProof with fresh outer S2S headers -> 401 fed_clock_skew
    const acceptPath = `/v1/tea/federation/invites/${encodeURIComponent(createdInv.token)}/accept`;
    const staleAcceptNonce = generateTeaFederationNonce();
    const staleAcceptProof = signTeaFederationAcceptProof({
      signPrivateKey: bobKeys.signPrivateKey,
      token: createdInv.token,
      originRelayUrl: nodeHub.baseUrl,
      acceptor: {
        identityId: bobKeys.identityId,
        signPublicKey: bobKeys.signPublicKey,
        dhPublicKey: bobKeys.dhPublicKey,
      },
      acceptorRelayUrl: "",
      timestampMs: stale24hTs,
      nonce: staleAcceptNonce,
    });
    const staleAcceptRes = await signedPost(
      acceptPath,
      {
        acceptor: {
          identityId: bobKeys.identityId,
          displayName: "Bob Replay Guard",
          signPublicKey: bobKeys.signPublicKey,
          dhPublicKey: bobKeys.dhPublicKey,
        },
        acceptProof: staleAcceptProof,
        delegationCert: bobCert,
        acceptorRelayUrl: "",
        timestampMs: stale24hTs,
        nonce: staleAcceptNonce,
      },
      relayBFed,
    );
    assert.equal(staleAcceptRes.status, 401);
    assert.equal(((await staleAcceptRes.json()) as { error?: { code?: string } }).error?.code, "fed_clock_skew");

    // 4. Replayed acceptProof nonce with fresh outer S2S headers -> first 200, second 409 fed_nonce_replay!
    const freshAcceptNonce = generateTeaFederationNonce();
    const freshAcceptProof = signTeaFederationAcceptProof({
      signPrivateKey: bobKeys.signPrivateKey,
      token: createdInv.token,
      originRelayUrl: nodeHub.baseUrl,
      acceptor: {
        identityId: bobKeys.identityId,
        signPublicKey: bobKeys.signPublicKey,
        dhPublicKey: bobKeys.dhPublicKey,
      },
      acceptorRelayUrl: "",
      timestampMs: now,
      nonce: freshAcceptNonce,
    });
    const acceptPayload = {
      acceptor: {
        identityId: bobKeys.identityId,
        displayName: "Bob Replay Guard",
        signPublicKey: bobKeys.signPublicKey,
        dhPublicKey: bobKeys.dhPublicKey,
      },
      acceptProof: freshAcceptProof,
      delegationCert: bobCert,
      acceptorRelayUrl: "",
      timestampMs: now,
      nonce: freshAcceptNonce,
    };
    const acceptFirst = await signedPost(acceptPath, acceptPayload, relayBFed);
    assert.equal(acceptFirst.status, 200);

    const acceptReplay = await signedPost(acceptPath, acceptPayload, relayBFed);
    assert.equal(acceptReplay.status, 409, "Replaying acceptProof nonce with fresh outer S2S headers MUST return 409");
    assert.equal(((await acceptReplay.json()) as { error?: { code?: string } }).error?.code, "fed_nonce_replay");
  });

  test("8. P1-2 Regression: Sleeping Local/NAT Relay Still Discovers Accepted Hub Friend After Invite TTL Expiry", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-p1-watch-"));
    const nodeHub = await startTestRelay({ dir, name: "watch-hub", mode: "public" });
    const nodeNatA = await startTestRelay({ dir, name: "watch-nat-a", mode: "nat", federationPullCooldownMs: 50 });
    const nodeNatB = await startTestRelay({ dir, name: "watch-nat-b", mode: "nat", federationPullCooldownMs: 50 });
    t.after(async () => {
      await nodeNatA.relay.close();
      await nodeNatB.relay.close();
      await nodeHub.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const devA = nodeNatA.relay.store.createDevice({ kind: "viewer", name: "Sleeping Alice" });
    const devB = nodeNatB.relay.store.createDevice({ kind: "viewer", name: "Bob Accepted" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeNatA.baseUrl, devA.token),
      deviceId: devA.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alice Sleep",
      universalInviteBaseUrl: nodeNatA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeNatB.baseUrl, devB.token),
      deviceId: devB.device.id,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Bob Early",
      universalInviteBaseUrl: nodeNatB.baseUrl,
    });
    await alice.init();
    await bob.init();
    await alice.setFederationHubUrl(nodeHub.baseUrl);

    // Alice issues a short-TTL (1s = TEA_INVITE_MIN_TTL_MS) Hub invite while offline (no WS open).
    const inv = await alice.createInvite("dm", undefined, TEA_INVITE_MIN_TTL_MS);
    assert.equal(inv.invite.hubRelayUrl, nodeHub.baseUrl);

    // Bob accepts BEFORE the 1s invite expires and immediately sends a secret DM.
    const accepted = await bob.acceptInvite(inv.url);
    const wakeSecret = "醒来之后也能收到这条离线密文消息-P1-2";
    await bob.sendMessage(accepted.room.id, wakeSecret);

    // Wait strictly past the 1s invite expiry (`poll_until` expired, simulating Alice sleeping >15m).
    await new Promise((r) => setTimeout(r, TEA_INVITE_MIN_TTL_MS + 180));
    const aliceId = alice.getSnapshot().identity!.identityId;
    assert.equal(
      nodeNatA.relay.tea.listActiveHubWatches(aliceId, Date.now(), { pollingOnly: true }).length,
      0,
      "High-frequency polling window should expire once invite TTL passes",
    );
    assert.equal(
      nodeNatA.relay.tea.listActiveHubWatches(aliceId, Date.now()).length,
      1,
      "7-day discovery retention watch must remain intact after invite TTL passes",
    );

    // Alice wakes up and calls bootstrap/syncAll -> MUST discover the room and decrypt Bob's message!
    await alice.syncAll();
    const aliceMsgs = alice.getSnapshot().messagesByRoom[accepted.room.id] ?? [];
    assert.ok(
      aliceMsgs.some((m) => m.verified && m.text === wakeSecret),
      "Alice MUST discover Hub room and decrypt Bob's message even after waking up past invite TTL",
    );

    // Also verify configured-Hub fallback when watch table is emptied while delegationCert remains persisted!
    const devC = nodeNatB.relay.store.createDevice({ kind: "viewer", name: "Carol Fallback" });
    const carol = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeNatB.baseUrl, devC.token),
      deviceId: devC.device.id,
      accountId: "carol-fallback",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Carol Fallback",
      universalInviteBaseUrl: nodeNatB.baseUrl,
    });
    await carol.init();
    const inv2 = await alice.createInvite("dm", undefined, TEA_INVITE_MIN_TTL_MS);
    const accepted2 = await carol.acceptInvite(inv2.url);
    const fallbackSecret = "回退探测也能找回好友-P1-2";
    await carol.sendMessage(accepted2.room.id, fallbackSecret);

    // Simulate all watches aged out while local delegationCert + configured Hub still exist.
    const natADb = new DatabaseSync(nodeNatA.dbPath);
    try {
      natADb.prepare("DELETE FROM tea_federation_hub_watches").run();
    } finally {
      natADb.close();
    }
    assert.equal(nodeNatA.relay.tea.listActiveHubWatches(aliceId).length, 0);

    await alice.syncAll();
    const aliceMsgs2 = alice.getSnapshot().messagesByRoom[accepted2.room.id] ?? [];
    assert.ok(
      aliceMsgs2.some((m) => m.verified && m.text === fallbackSecret),
      "Configured-Hub fallback MUST still discover room & decrypt message when watch row is absent",
    );
    assertDbContainsZeroSecrets(nodeHub.dbPath, [wakeSecret, fallbackSecret], "Hub C (P1-2)");
  });

  test("9. P1-3 Regression: Self-Federation Loop Prevented Across Localhost & Public-URL Aliases", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-p1-self-"));
    const nodeA = await startTestRelay({ dir, name: "self-alias-a", mode: "public" });
    // Advertise a public HTTPS alias while local clients connect via `http://127.0.0.1:<port>`.
    const publicAlias = "https://alias-a.example.com";
    nodeA.relay.setPublicUrl(publicAlias);
    t.after(async () => {
      await nodeA.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const devAlice = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alias Alice" });
    const devBob = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alias Bob" });
    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, devAlice.token),
      deviceId: devAlice.device.id,
      accountId: "alias-alice",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alias Alice",
      universalInviteBaseUrl: publicAlias,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, devBob.token),
      deviceId: devBob.device.id,
      accountId: "alias-bob",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alias Bob",
      universalInviteBaseUrl: nodeA.baseUrl, // Connects via 127.0.0.1 while invite uses publicAlias!
    });
    await alice.init();
    await bob.init();

    // Case A: Client-side engine recognizes localInfo.publicBaseUrl and accepts locally.
    const inv1 = await alice.createInvite("dm");
    assert.ok(inv1.url.startsWith(`${publicAlias}/tea/invite/`));
    const accepted1 = await bob.acceptInvite(inv1.url);
    assert.equal(accepted1.room.originRelayUrl, undefined, "Same-Relay alias accept MUST NOT set originRelayUrl");
    assert.equal(accepted1.room.federated, undefined, "Same-Relay alias accept MUST NOT mark room federated");

    // Case B: Server defense-in-depth — direct POST to /v1/tea/invites/remote-preview and remote-accept
    // targeting own public alias OR localhost alias MUST route directly to local invite without S2S loop!
    const devCarol = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alias Carol" });
    const carol = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, devCarol.token),
      deviceId: devCarol.device.id,
      accountId: "alias-carol",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alias Carol",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    await carol.init();
    const inv2 = await alice.createInvite("dm");
    const localhostAlias = `http://localhost:${nodeA.port}`;

    const directPreview = await fetch(`${nodeA.baseUrl}/v1/tea/invites/remote-preview`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${devCarol.token}` },
      body: JSON.stringify({ remoteRelayUrl: localhostAlias, token: inv2.invite.token }),
    });
    assert.equal(directPreview.status, 200);
    const previewJson = (await directPreview.json()) as { homeRelayUrl?: string; token?: string };
    assert.equal(previewJson.homeRelayUrl, undefined, "Self-alias remote-preview must return local preview");

    const directAccept = await fetch(`${nodeA.baseUrl}/v1/tea/invites/remote-accept`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${devCarol.token}` },
      body: JSON.stringify({ remoteRelayUrl: localhostAlias, token: inv2.invite.token }),
    });
    assert.equal(directAccept.status, 200);
    const acceptJson = (await directAccept.json()) as { room: { id: string; originRelayUrl?: string; federated?: boolean } };
    assert.equal(acceptJson.room.originRelayUrl, undefined);
    assert.equal(acceptJson.room.federated, undefined);

    // Verify SQLite has ZERO self-federated rooms (`origin_relay_url != ''`)
    assert.equal(nodeA.relay.tea.listFederatedRoomsForIdentity().length, 0);
    const nodeADb = new DatabaseSync(nodeA.dbPath);
    let fedRoomCount = -1;
    try {
      fedRoomCount = (
        nodeADb.prepare("SELECT COUNT(*) AS cnt FROM tea_rooms WHERE origin_relay_url != ''").get() as {
          cnt: number;
        }
      ).cnt;
    } finally {
      nodeADb.close();
    }
    assert.equal(fedRoomCount, 0, "Zero self-federated rooms may exist in SQLite");
  });

  test("10. Live-Multi-Server P0 Regression: 3-Party Mixed Group (Origin A + Hub B + NAT Member Using Hub B) Never Hijacks Canonical Origin", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-fed-mixed-group-"));
    const nodeA = await startTestRelay({ dir, name: "origin-a", mode: "public", federationPullCooldownMs: 0 });
    const nodeB = await startTestRelay({ dir, name: "hub-b", mode: "public", federationPullCooldownMs: 0 });
    const nodeNat = await startTestRelay({ dir, name: "nat-c", mode: "nat", federationPullCooldownMs: 0 });
    t.after(async () => {
      await Promise.all([nodeA.relay.close(), nodeB.relay.close(), nodeNat.relay.close()]);
      rmSync(dir, { recursive: true, force: true });
    });

    const devA = nodeA.relay.store.createDevice({ kind: "viewer", name: "Alice Origin" });
    const devB = nodeB.relay.store.createDevice({ kind: "viewer", name: "Bob Hub" });
    const devNat = nodeNat.relay.store.createDevice({ kind: "viewer", name: "Carol NAT" });

    const alice = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeA.baseUrl, devA.token),
      deviceId: devA.device.id,
      accountId: "mixed-alice",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Alice Origin",
      universalInviteBaseUrl: nodeA.baseUrl,
    });
    const bob = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeB.baseUrl, devB.token),
      deviceId: devB.device.id,
      accountId: "mixed-bob",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Bob Hub",
      universalInviteBaseUrl: nodeB.baseUrl,
    });
    const carol = new TeaHouseEngine({
      transport: makeRelayHttpTransport(nodeNat.baseUrl, devNat.token),
      deviceId: devNat.device.id,
      accountId: "mixed-carol",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Carol NAT",
      universalInviteBaseUrl: nodeNat.baseUrl,
    });
    await Promise.all([alice.init(), bob.init(), carol.init()]);

    // Carol (NAT) configures Hub B as her rendezvous Hub and creates a Hub-backed invite so Hub B
    // stores Carol's delegationCert AND Carol has an active Hub watch against Hub B.
    await carol.setFederationHubUrl(nodeB.baseUrl);
    const natHubInvite = await carol.createInvite("dm");
    assert.ok(natHubInvite.url.startsWith(`${nodeB.baseUrl}/tea/invite/`));

    // Alice (Origin A) creates a 3-party group and invites BOTH Bob (Public B) and Carol (NAT).
    const group = await alice.createGroup("跨地域三端混布茶桌", []);
    const invForBob = await alice.createInvite("group", group.id);
    const invForCarol = await alice.createInvite("group", group.id);
    await bob.acceptInvite(invForBob.url);
    await carol.acceptInvite(invForCarol.url);

    // Confirm Hub B (which mirrored Alice's group) NEVER advertises Alice's mirrored group as a Hub room!
    const carolId = carol.getSnapshot().identity!.identityId;
    const natFedKp = nodeNat.relay.tea.getOrCreateFederationKeyPair();
    const hubRooms = nodeB.relay.tea.listFederatedRoomsForMember({
      memberIdentityId: carolId,
      remoteFedPubKey: natFedKp.signPublicKey,
    });
    assert.equal(
      hubRooms.rooms.some((r) => r.id === group.id),
      false,
      "Hub B MUST NOT advertise a room mirrored from canonical Origin A",
    );

    // Trigger Carol bootstrap/syncAll (which polls Hub B) and verify Carol's origin_relay_url stays pinned to Origin A!
    await carol.syncAll();
    const readNatOrigin = () => {
      const db = new DatabaseSync(nodeNat.dbPath, { readOnly: true });
      try {
        return db
          .prepare("SELECT origin_relay_url, origin_federation_pubkey FROM tea_rooms WHERE id = ?")
          .get(group.id) as { origin_relay_url: string; origin_federation_pubkey: string } | undefined;
      } finally {
        db.close();
      }
    };
    const originRowBefore = readNatOrigin();
    assert.equal(originRowBefore?.origin_relay_url, nodeA.baseUrl, "Carol's room MUST stay pinned to Origin A");
    assert.equal(
      originRowBefore?.origin_federation_pubkey,
      nodeA.relay.tea.getOrCreateFederationKeyPair().signPublicKey,
    );

    // Defense-in-depth: even if a buggy/malicious Hub B forcefully returns Origin A's room summary,
    // `syncDiscoveredHubRooms` MUST refuse to overwrite Carol's canonical origin!
    const bobGroupSummary = bob.getSnapshot().rooms.find((r) => r.id === group.id);
    assert.ok(bobGroupSummary, "Bob should have the group summary");
    const spoofedRes = nodeNat.relay.tea.syncDiscoveredHubRooms({
      localIdentityId: carolId,
      hubRelayUrl: nodeB.baseUrl,
      hubFederationPubKey: nodeB.relay.tea.getOrCreateFederationKeyPair().signPublicKey,
      remoteRooms: [bobGroupSummary!],
    });
    assert.deepEqual(spoofedRes.updatedRoomIds, [], "Spoofed Hub room MUST be ignored when canonical origin differs");
    assert.equal(readNatOrigin()?.origin_relay_url, nodeA.baseUrl, "Canonical origin MUST remain pinned to Origin A");

    // Sync sender keys across all 3 participants and exchange encrypted group messages in ALL 3 directions!
    await Promise.all([alice.syncAll(), bob.syncAll(), carol.syncAll()]);
    const msgFromAlice = "北京源中继群主消息-MIXED-P0";
    const msgFromBob = "香港公网成员群消息-MIXED-P0";
    const msgFromCarol = "本机NAT成员经源中继发群消息-MIXED-P0";

    await alice.sendMessage(group.id, msgFromAlice);
    await bob.sendMessage(group.id, msgFromBob);
    await carol.sendMessage(group.id, msgFromCarol);

    // Wait for async cross-relay fanout + NAT pull catch-up
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 150));
      await Promise.all([alice.syncAll(), bob.syncAll(), carol.syncAll()]);
      const aTexts = new Set((alice.getSnapshot().messagesByRoom[group.id] ?? []).filter((m) => m.verified).map((m) => m.text));
      const bTexts = new Set((bob.getSnapshot().messagesByRoom[group.id] ?? []).filter((m) => m.verified).map((m) => m.text));
      const cTexts = new Set((carol.getSnapshot().messagesByRoom[group.id] ?? []).filter((m) => m.verified).map((m) => m.text));
      if (
        aTexts.has(msgFromCarol) &&
        aTexts.has(msgFromBob) &&
        bTexts.has(msgFromCarol) &&
        bTexts.has(msgFromAlice) &&
        cTexts.has(msgFromAlice) &&
        cTexts.has(msgFromBob)
      ) {
        break;
      }
    }

    for (const [label, engine] of [
      ["Alice (Origin A)", alice],
      ["Bob (Public/Hub B)", bob],
      ["Carol (Local NAT)", carol],
    ] as const) {
      const verifiedTexts = new Set(
        (engine.getSnapshot().messagesByRoom[group.id] ?? []).filter((m) => m.verified).map((m) => m.text),
      );
      assert.ok(verifiedTexts.has(msgFromAlice), `${label} must decrypt Alice's message`);
      assert.ok(verifiedTexts.has(msgFromBob), `${label} must decrypt Bob's message`);
      assert.ok(verifiedTexts.has(msgFromCarol), `${label} must decrypt Carol's message`);
    }

    assertDbContainsZeroSecrets(nodeA.dbPath, [msgFromAlice, msgFromBob, msgFromCarol], "Origin A (Test #10)");
    assertDbContainsZeroSecrets(nodeB.dbPath, [msgFromAlice, msgFromBob, msgFromCarol], "Hub B (Test #10)");
    assertDbContainsZeroSecrets(nodeNat.dbPath, [msgFromAlice, msgFromBob, msgFromCarol], "NAT C (Test #10)");
  });
});
