/**
 * Permanent Mobile regression suite (`v0.3.46-beta.32` Bug 2):
 * 1. Deep-link invite arriving while `vaultLocked === true` (via `enableTeaHouseAndPreviewInvite`,
 *    `previewInvite`, or `consumeQueuedInviteLink`) preserves `queuedInviteLink` without dropping it
 *    and automatically previews into `pendingInvitePreview` once the vault unlocks.
 * 2. Concurrent duplicate `acceptPendingInvite()` taps coalesce into strictly ONE `/accept` call.
 * 3. Mobile Tea House engine omits hardcoded `?accountId=default` so non-default bound accounts
 *    auto-resolve cleanly with zero HTTP 403 `vault_account_mismatch`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  registerMobileTeaDeeplinkRenderHooks,
  resetMobileDeeplinkMocks,
} from "./_teaInviteDeeplinkRenderHelper.mjs";

registerMobileTeaDeeplinkRenderHooks();

const {
  buildTeaUniversalInviteUrl,
  computeTeaFingerprint,
  computeTeaInviteHandshakeMac,
  deriveTeaIdentityId,
  generateTeaIdentityKeys,
  generateTeaInviteHandshakeKey,
  generateTeaVaultSyncKey,
  sealTeaDeviceVault,
} = await import("@herdr-pocket/protocol");
const { useSettings } = await import("../src/lib/store.ts");
const { resetAssistantThreadFences, useAssistant } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");

describe("b32 Mobile Bug 2: Partner invite vaultLocked replay & duplicate-tap accept coalescing", () => {
  test("preserves queued invite during vaultLocked, replays on unlock, avoids hardcoded accountId=default, and coalesces duplicate accept", async () => {
    const origFetch = globalThis.fetch;
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();
    resetAssistantThreadFences("server-switch");
    useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "mobile-b32-test" });
    useAssistant.setState({ teaHouseEnabled: true, settingsHydrated: true });

    const boundAccountId = "acct_mobile_partner";
    const ownerKeys = generateTeaIdentityKeys();
    const realVaultSecret = generateTeaVaultSyncKey();
    const sealed = await sealTeaDeviceVault(realVaultSecret, boundAccountId, ownerKeys, 1);
    const ownerIdentity = {
      identityId: ownerKeys.identityId,
      accountId: boundAccountId,
      displayName: "手机小羊",
      avatarId: "xiaoyang-color",
      signPublicKey: ownerKeys.signPublicKey,
      dhPublicKey: ownerKeys.dhPublicKey,
      fingerprint: ownerKeys.fingerprint,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };

    const peerKeys = generateTeaIdentityKeys();
    const peerIdentity = {
      identityId: peerKeys.identityId,
      accountId: "acct_peer_mob",
      displayName: "星猫伙伴",
      avatarId: "star-cat",
      signPublicKey: peerKeys.signPublicKey,
      dhPublicKey: peerKeys.dhPublicKey,
      fingerprint: computeTeaFingerprint(peerKeys.signPublicKey, peerKeys.dhPublicKey),
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };
    const token = "t_b32MobileInvite_123456";
    const handshakeKey = generateTeaInviteHandshakeKey();
    const handshakeMac = computeTeaInviteHandshakeMac(handshakeKey, {
      identityId: peerIdentity.identityId,
      signPublicKey: peerIdentity.signPublicKey,
      dhPublicKey: peerIdentity.dhPublicKey,
      kind: "dm",
    });
    const inviteUrl = buildTeaUniversalInviteUrl("https://pocket.example.com", token, handshakeKey);

    const vaultGetUrls: string[] = [];
    let acceptCallCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

      if (url.includes("/v1/tea/vault") && method === "GET") {
        vaultGetUrls.push(url);
        return okJson({
          accountId: boundAccountId,
          vault: { ...sealed, accountId: boundAccountId, updatedAt: Date.now() },
          identity: ownerIdentity,
          hasSocialData: true,
          peerCount: 1,
          roomCount: 1,
          groupCount: 0,
          messageCount: 1,
          boundDeviceNames: ["Primary Mac"],
        });
      }
      if (url.includes("/v1/tea/device-grants/request") && method === "POST") {
        return okJson({
          requestId: "tdg_b32_mobile_test_01",
          expiresAt: Date.now() + 60_000,
          onlineBoundDeviceCount: 0,
          onlineBoundDeviceNames: [],
        });
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        assert.equal(body.accountId, boundAccountId);
        assert.equal(deriveTeaIdentityId(String(body.signPublicKey), String(body.dhPublicKey)), ownerKeys.identityId);
        return okJson({ identity: ownerIdentity, vault: { ...sealed, accountId: boundAccountId, updatedAt: Date.now() } });
      }
      if (url.includes("/v1/tea/bootstrap") && method === "GET") {
        return okJson({ identity: ownerIdentity, peers: [], rooms: [] });
      }
      if (url.includes("/v1/tea/federation/local-info") && method === "GET") {
        return okJson({
          federationSignPublicKey: "fed_pub_b32_mobile",
          publicBaseUrl: "https://pocket.example.com",
          isLocalOrPrivate: false,
          federationHubUrl: "",
        });
      }
      if (url.includes(`/v1/tea/invites/${token}/accept`) && method === "POST") {
        acceptCallCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return okJson({
          peer: peerIdentity,
          room: {
            id: "dm_b32_mobile_room",
            kind: "dm",
            title: peerIdentity.displayName,
            createdBy: peerIdentity.identityId,
            lastSeq: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            members: [
              { ...peerIdentity, role: "owner", joinedAt: Date.now(), leftAt: null, keyEpoch: 0 },
              { ...ownerIdentity, role: "member", joinedAt: Date.now(), leftAt: null, keyEpoch: 0 },
            ],
          },
        });
      }
      if (url.includes(`/v1/tea/invites/${token}`) && method === "GET") {
        return okJson({
          token,
          kind: "dm",
          handshakeMac,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 300_000,
          creator: peerIdentity,
        });
      }
      return okJson({});
    }) as typeof fetch;

    try {
      // 1. Previewing invite while vault is locked MUST preserve queuedInviteLink
      await assert.rejects(() => useTeaHouse.getState().previewInvite(inviteUrl), /同步加密钥匙/);
      assert.equal(useTeaHouse.getState().vaultLocked, true);
      assert.equal(useTeaHouse.getState().queuedInviteLink, inviteUrl);
      assert.equal(vaultGetUrls.some((u) => u.includes("accountId=default")), false);

      // Calling consumeQueuedInviteLink while still locked MUST NOT drop queuedInviteLink
      const earlyConsume = await useTeaHouse.getState().consumeQueuedInviteLink();
      assert.equal(earlyConsume, null);
      assert.equal(useTeaHouse.getState().queuedInviteLink, inviteUrl);

      // 2. Unlock vault -> queued invite replays automatically into pendingInvitePreview
      const unlocked = await useTeaHouse.getState().setCustomPairSecret(realVaultSecret);
      assert.equal(unlocked, true);
      for (let i = 0; i < 40 && !useTeaHouse.getState().pendingInvitePreview; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(useTeaHouse.getState().pendingInvitePreview?.rawLink, inviteUrl);
      assert.equal(useTeaHouse.getState().pendingInvitePreview?.preview.creator.displayName, "星猫伙伴");

      // 3. Concurrent duplicate acceptPendingInvite() taps coalesce into ONE /accept call
      const [a1, a2] = await Promise.all([
        useTeaHouse.getState().acceptPendingInvite(),
        useTeaHouse.getState().acceptPendingInvite(),
      ]);
      assert.equal(acceptCallCount, 1, "concurrent duplicate taps must coalesce into 1 /accept call");
      assert.equal(a1.room.id, "dm_b32_mobile_room");
      assert.equal(a2.room.id, "dm_b32_mobile_room");
      assert.equal(useTeaHouse.getState().pendingInvitePreview, null);
    } finally {
      useTeaHouse.getState().reset();
      useAssistant.setState({ teaHouseEnabled: false, settingsHydrated: false });
      globalThis.fetch = origFetch;
    }
  });
});
