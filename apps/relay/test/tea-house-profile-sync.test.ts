import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_STATUS_PRESETS,
  TeaHouseEngine,
  generateTeaVaultSyncKey,
  type ServerFrame,
  type TeaIncomingServerFrame,
  type TeaTransport,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

interface RelayViewerClient {
  deviceId: string;
  token: string;
  ws: WebSocket;
  frames: ServerFrame[];
  transport: TeaTransport;
  close(): Promise<void>;
}

async function openViewer(port: number, relay: Relay, name: string): Promise<RelayViewerClient> {
  const created = relay.store.createDevice({ kind: "viewer", name });
  const token = created.token;
  const deviceId = created.device.id;
  const frames: ServerFrame[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS connect timeout for ${name}`)), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  ws.on("message", (raw) => {
    try {
      frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
    } catch {
      // ignore
    }
  });
  const transport: TeaTransport = {
    async request<T>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> {
      const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: opts?.method ?? (opts?.body !== undefined ? "POST" : "GET"),
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const json = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
      if (!resp.ok) {
        throw new Error(json.error?.message || `HTTP ${resp.status}`);
      }
      return json as T;
    },
  };
  return {
    deviceId,
    token,
    ws,
    frames,
    transport,
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
        await new Promise((r) => setTimeout(r, 30));
      }
    },
  };
}

async function waitFor<T>(fn: () => T | null | undefined, label: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("Tea House Relay real user profile persistence & multi-device sync (Wave 7)", () => {
  let tmpDir: string;
  let relay: Relay;
  let port: number;
  const openClients: RelayViewerClient[] = [];

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "herdr-tea-profile-"));
    relay = new Relay({ dbPath: join(tmpDir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
    port = await relay.listen(0, "127.0.0.1");
  });

  after(async () => {
    for (const c of openClients) await c.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns zero fake demo peers on real Relay, persists PATCH /v1/tea/identity, and pushes profile_updated to PC + Mobile + friends", async () => {
    const alicePc = await openViewer(port, relay, "Alice-Mac");
    const alicePhone = await openViewer(port, relay, "Alice-Phone");
    const bobPc = await openViewer(port, relay, "Bob-Mac");
    openClients.push(alicePc, alicePhone, bobPc);

    const aliceVaultKey = generateTeaVaultSyncKey();
    const bobVaultKey = generateTeaVaultSyncKey();

    const alicePcEng = new TeaHouseEngine({
      transport: alicePc.transport,
      deviceId: alicePc.deviceId,
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      pairSecret: aliceVaultKey,
    });
    const alicePhoneEng = new TeaHouseEngine({
      transport: alicePhone.transport,
      deviceId: alicePhone.deviceId,
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      pairSecret: aliceVaultKey,
    });
    const bobEng = new TeaHouseEngine({
      transport: bobPc.transport,
      deviceId: bobPc.deviceId,
      accountId: "bob-account",
      pairSecret: bobVaultKey,
      displayName: "阿博",
    });

    for (const [client, eng] of [
      [alicePc, alicePcEng],
      [alicePhone, alicePhoneEng],
      [bobPc, bobEng],
    ] as const) {
      client.ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as ServerFrame;
        if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
          void eng.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
        }
      });
    }

    // 1. Fresh user on real Relay has ZERO fake demo friends or rooms
    await alicePcEng.init();
    assert.equal(alicePcEng.getSnapshot().identity?.displayName, "Alice-Mac");
    assert.deepEqual(alicePcEng.getSnapshot().peers, []);
    assert.deepEqual(alicePcEng.getSnapshot().rooms, []);

    // 2. Alice updates her real user profile via PATCH /v1/tea/identity
    const patched = await alicePcEng.updateProfile({
      displayName: "林清茶",
      statusText: TEA_STATUS_PRESETS[0],
      avatarId: "fox-architect",
    });
    assert.equal(patched.displayName, "林清茶");
    assert.equal(patched.statusText, TEA_STATUS_PRESETS[0]);
    assert.equal(patched.avatarId, "fox-architect");

    // 3. Alice's Mobile device binds the same vault -> inherits her saved profile WITHOUT overwriting it
    await alicePhoneEng.init();
    assert.equal(alicePhoneEng.getSnapshot().identity?.identityId, patched.identityId);
    assert.equal(alicePhoneEng.getSnapshot().identity?.displayName, "林清茶");
    assert.equal(alicePhoneEng.getSnapshot().identity?.statusText, TEA_STATUS_PRESETS[0]);
    assert.equal(alicePhoneEng.getSnapshot().identity?.avatarId, "fox-architect");

    // 4. Bob joins via 15-min ephemeral invite -> sees Alice's real displayName, statusText, avatarId
    await bobEng.init();
    const inv = await alicePcEng.createInvite("dm");
    await bobEng.acceptInvite(inv.url);
    await waitFor(
      () => bobEng.getSnapshot().peers.find((p) => p.peerIdentityId === patched.identityId),
      "Bob sees Alice in peers",
    );
    const aliceInBob = bobEng.getSnapshot().peers.find((p) => p.peerIdentityId === patched.identityId)!;
    assert.equal(aliceInBob.displayName, "林清茶");
    assert.equal(aliceInBob.statusText, TEA_STATUS_PRESETS[0]);
    assert.equal(aliceInBob.avatarId, "fox-architect");

    // 5. Alice edits her profile from Mobile -> BOTH Alice PC and Bob receive live WS `profile_updated` and converge!
    await alicePhoneEng.updateProfile({
      displayName: "林清茶 · 移动端",
      statusText: TEA_STATUS_PRESETS[1],
      avatarId: "panda-ops",
    });

    await waitFor(
      () => alicePcEng.getSnapshot().identity?.displayName === "林清茶 · 移动端",
      "Alice PC synced updated profile",
    );
    assert.equal(alicePcEng.getSnapshot().identity?.statusText, TEA_STATUS_PRESETS[1]);
    assert.equal(alicePcEng.getSnapshot().identity?.avatarId, "panda-ops");

    await waitFor(
      () =>
        bobEng.getSnapshot().peers.find((p) => p.peerIdentityId === patched.identityId)?.displayName ===
        "林清茶 · 移动端",
      "Bob synced Alice updated profile",
    );
    const updatedAliceInBob = bobEng.getSnapshot().peers.find((p) => p.peerIdentityId === patched.identityId)!;
    assert.equal(updatedAliceInBob.statusText, TEA_STATUS_PRESETS[1]);
    assert.equal(updatedAliceInBob.avatarId, "panda-ops");

    // 6. Invalid PATCH payloads are strictly rejected with HTTP 400
    const badAvatar = await fetch(`http://127.0.0.1:${port}/v1/tea/identity`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${alicePc.token}`, "content-type": "application/json" },
      body: JSON.stringify({ avatarId: "https://untrusted.example/x.png" }),
    });
    assert.equal(badAvatar.status, 400);

    const blankName = await fetch(`http://127.0.0.1:${port}/v1/tea/identity`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${alicePc.token}`, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "   " }),
    });
    assert.equal(blankName.status, 400);
  });
});
