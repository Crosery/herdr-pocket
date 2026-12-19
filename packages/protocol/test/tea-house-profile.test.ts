import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_MAX_STATUS_LEN,
  TEA_PROFILE_AVATAR_IDS,
  TEA_STATUS_PRESETS,
  TeaHouseEngine,
  createDemoTeaTransport,
  generateTeaVaultSyncKey,
  normalizeTeaProfilePatch,
  type TeaPublicIdentity,
  type TeaTransport,
} from "../src/index.ts";

describe("Tea House Wave 7 user profile contract & engine sync", () => {
  it("normalizes valid profile patches and rejects blank names or non-allowlisted avatars", () => {
    assert.deepEqual(
      normalizeTeaProfilePatch({
        displayName: "  林间   茶客  ",
        statusText: `  ${TEA_STATUS_PRESETS[0]}  `,
        avatarId: TEA_PROFILE_AVATAR_IDS[2],
      }),
      {
        displayName: "林间 茶客",
        statusText: TEA_STATUS_PRESETS[0],
        avatarId: TEA_PROFILE_AVATAR_IDS[2],
      },
    );

    // Clearing statusText to empty string is valid
    assert.deepEqual(normalizeTeaProfilePatch({ statusText: "   " }), { statusText: "" });

    // Clamps statusText to TEA_MAX_STATUS_LEN
    const longStatus = "茶".repeat(TEA_MAX_STATUS_LEN + 25);
    assert.equal(normalizeTeaProfilePatch({ statusText: longStatus })?.statusText?.length, TEA_MAX_STATUS_LEN);

    // Rejects invalid patches
    assert.equal(normalizeTeaProfilePatch({}), null);
    assert.equal(normalizeTeaProfilePatch({ displayName: "   " }), null);
    assert.equal(normalizeTeaProfilePatch({ avatarId: "https://evil.example/a.png" }), null);
    assert.equal(normalizeTeaProfilePatch({ avatarId: "custom:abc" }), null);
    assert.equal(normalizeTeaProfilePatch({ statusText: 123 }), null);
  });

  it("updates displayName, statusText, and avatarId via PATCH /v1/tea/identity in demo mode", async () => {
    const demo = createDemoTeaTransport("pc-profile-test");
    const engine = new TeaHouseEngine({
      transport: demo.transport,
      deviceId: "pc-profile-test",
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "我的茶号",
      avatarId: TEA_PROFILE_AVATAR_IDS[0],
    });
    await engine.init();

    const updated = await engine.updateProfile({
      displayName: "清风茶客",
      statusText: TEA_STATUS_PRESETS[0],
      avatarId: "fox-architect",
    });
    assert.equal(updated.displayName, "清风茶客");
    assert.equal(updated.statusText, TEA_STATUS_PRESETS[0]);
    assert.equal(updated.avatarId, "fox-architect");
    assert.equal(engine.getSnapshot().identity?.displayName, "清风茶客");
    assert.equal(engine.getSnapshot().identity?.statusText, TEA_STATUS_PRESETS[0]);
    assert.equal(engine.getSnapshot().identity?.avatarId, "fox-architect");

    // Demo peers also carry their own statusText lines
    assert.ok(engine.getSnapshot().peers.every((p) => Boolean(p.statusText)));

    // Clearing statusText removes it cleanly
    const cleared = await engine.updateProfile({ statusText: "" });
    assert.equal(cleared.statusText, undefined);
    assert.equal(cleared.displayName, "清风茶客");
  });

  it("init() never overwrites an existing Relay profile and profile_updated frame refreshes peers", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    let bootstrapCalls = 0;
    let storedIdentity: TeaPublicIdentity | null = null;
    let storedVault: Record<string, unknown> | null = null;

    const transport: TeaTransport = {
      async request<T>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> {
        const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
        const body = (opts?.body ?? {}) as Record<string, unknown>;
        if (path.startsWith("/v1/tea/vault") && method === "GET") {
          return { vault: storedVault, identity: storedIdentity } as T;
        }
        if (path === "/v1/tea/vault" && method === "PUT") {
          storedVault = { ...body, updatedAt: Date.now() };
          return { vault: storedVault } as T;
        }
        if (path === "/v1/tea/identity" && method === "POST") {
          postBodies.push(body);
          if (!storedIdentity) {
            storedIdentity = {
              identityId: "id_existing",
              accountId: TEA_DEFAULT_ACCOUNT_ID,
              displayName: String(body.displayName ?? "初始昵称"),
              avatarId: typeof body.avatarId === "string" ? body.avatarId : "xiaoyang-color",
              statusText: "在线 · 专注开发中",
              signPublicKey: String(body.signPublicKey),
              dhPublicKey: String(body.dhPublicKey),
              fingerprint: "AAAA-BBBB-CCCC-DDDD",
              createdAt: 1,
              updatedAt: 1,
            };
          }
          return { identity: storedIdentity, vault: storedVault } as T;
        }
        if (path === "/v1/tea/bootstrap" && method === "GET") {
          bootstrapCalls += 1;
          return { identity: storedIdentity, peers: [], rooms: [] } as T;
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };

    const secret = generateTeaVaultSyncKey();
    const device1 = new TeaHouseEngine({
      transport,
      deviceId: "pc-1",
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      pairSecret: secret,
      displayName: "用户原名",
      avatarId: "kuro-cat",
    });
    await device1.init();
    // Match stored identityId to real derived key for second device check
    storedIdentity = {
      ...storedIdentity!,
      identityId: device1.getIdentityKeys()!.identityId,
      displayName: "用户在 Relay 保存的真名",
      avatarId: "panda-ops",
      statusText: "空闲可聊",
    };

    // Second device initializes with a different fallback name -> MUST NOT send displayName/avatarId to overwrite Relay
    const device2 = new TeaHouseEngine({
      transport,
      deviceId: "mobile-2",
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      pairSecret: secret,
      displayName: "不应覆盖的助理名",
      avatarId: "xiaoyang",
    });
    await device2.init();
    const secondPost = postBodies[1]!;
    assert.equal("displayName" in secondPost, false, "Re-init against known Relay identity must not overwrite displayName");
    assert.equal("avatarId" in secondPost, false, "Re-init against known Relay identity must not overwrite avatarId");
    assert.equal(device2.getSnapshot().identity?.displayName, "用户在 Relay 保存的真名");
    assert.equal(device2.getSnapshot().identity?.statusText, "空闲可聊");

    // Handling profile_updated WS event triggers syncAll()
    const beforeCalls = bootstrapCalls;
    const handled = await device2.handleServerFrame({
      type: "tea_event",
      event: { kind: "profile_updated", identityId: storedIdentity.identityId },
    });
    assert.equal(handled, true);
    assert.ok(bootstrapCalls > beforeCalls);
  });
});
