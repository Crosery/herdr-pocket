/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.15` QA P1-1):
 * Mobile reconnect / AppState active / syncAll while `vaultLocked === true` MUST call
 * `pollPendingDeviceGrant()` without recreating the engine or destroying the in-memory
 * ephemeral X25519 private key.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { TeaDeviceVaultRecord, TeaPublicIdentity } from "@herdr-pocket/protocol";
import { appStateListeners, installMobileTeaReconnectHooks, secureStoreMem } from "./_teaReconnectLoader.mjs";

installMobileTeaReconnectHooks();

const {
  TEA_DEFAULT_ACCOUNT_ID,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  sealTeaDeviceKeyGrant,
  sealTeaDeviceVault,
} = await import("@herdr-pocket/protocol");
const { useLive, useSettings } = await import("../src/lib/store.ts");
const { notifyTeaReconnect, resetAssistantThreadFences, useAssistant } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");

test("[QA P1-1] Mobile reconnect while vaultLocked preserves in-memory X25519 keypair and unlocks via pollPendingDeviceGrant()", async () => {
  const origFetch = globalThis.fetch;
  const primaryKeys = generateTeaIdentityKeys();
  const primarySyncKey = generateTeaVaultSyncKey();
  const sealedVault = await sealTeaDeviceVault(primarySyncKey, TEA_DEFAULT_ACCOUNT_ID, primaryKeys, 1);
  const cloudVault: TeaDeviceVaultRecord = { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealedVault, updatedAt: Date.now() };
  const cloudIdentity: TeaPublicIdentity = {
    identityId: primaryKeys.identityId,
    accountId: TEA_DEFAULT_ACCOUNT_ID,
    displayName: "Primary Mac",
    signPublicKey: primaryKeys.signPublicKey,
    dhPublicKey: primaryKeys.dhPublicKey,
    fingerprint: primaryKeys.fingerprint,
    createdAt: 1000,
    updatedAt: 1000,
  };

  let grantRequestCount = 0;
  let capturedReqId = "";
  let capturedDhPub = "";
  let fulfillOnNextPoll = false;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.includes("/v1/tea/vault") && method === "GET") {
      return new Response(
        JSON.stringify({
          vault: cloudVault,
          identity: cloudIdentity,
          hasSocialData: true,
          peerCount: 2,
          roomCount: 1,
          groupCount: 0,
          messageCount: 5,
          boundDeviceNames: ["Primary Mac"],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/v1/tea/device-grants/request") && method === "POST") {
      grantRequestCount += 1;
      capturedReqId = `tdg_mobile_reconn_${grantRequestCount}_xyz`;
      capturedDhPub = String(body.requesterDhPublicKey);
      return new Response(
        JSON.stringify({
          requestId: capturedReqId,
          expiresAt: Date.now() + 600_000,
          onlineBoundDeviceCount: 0,
          onlineBoundDeviceNames: [],
        }),
        { status: 200 },
      );
    }
    if (url.includes(`/v1/tea/device-grants/${capturedReqId}`) && method === "GET") {
      if (!fulfillOnNextPoll) {
        return new Response(JSON.stringify({ requestId: capturedReqId, status: "pending", expiresAt: Date.now() + 600_000 }), { status: 200 });
      }
      const env = await sealTeaDeviceKeyGrant({
        requestId: capturedReqId,
        accountId: TEA_DEFAULT_ACCOUNT_ID,
        requesterDeviceId: "dev_mob_preserve_x25519",
        requesterDhPublicKey: capturedDhPub,
        granterKeys: primaryKeys,
        vaultSyncKey: primarySyncKey,
      });
      return new Response(
        JSON.stringify({ requestId: capturedReqId, status: "fulfilled", expiresAt: Date.now() + 600_000, envelope: env }),
        { status: 200 },
      );
    }
    if (url.includes("/v1/tea/identity") && method === "POST") {
      return new Response(JSON.stringify({ identity: cloudIdentity, vault: cloudVault }), { status: 200 });
    }
    if (url.includes("/v1/tea/bootstrap")) {
      return new Response(JSON.stringify({ identity: cloudIdentity, peers: [], rooms: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    secureStoreMem.clear();
    useTeaHouse.getState().reset();
    resetAssistantThreadFences("server-switch");
    useLive.setState({ link: "offline" });
    useSettings.getState().set({ server: "https://relay-mob-reconn-preserve.example.com", deviceId: "dev_mob_preserve_x25519" });
    useAssistant.setState({ teaHouseEnabled: true });

    // Boot offline -> enters vaultLocked with grantRequestCount === 1
    assert.equal(await useTeaHouse.getState().ensureInitialized(), false);
    assert.equal(useTeaHouse.getState().vaultLocked, true);
    assert.equal(grantRequestCount, 1);

    // Triggering AppState -> active while pending does NOT destroy X25519 private key or recreate grant
    for (const cb of appStateListeners as Set<(s: string) => void>) cb("active");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(grantRequestCount, 1, "Foreground AppState active poll must reuse pending X25519 grant");

    // Primary device fulfills grant while Mobile was disconnected; Mobile reconnects via notifyTeaReconnect!
    fulfillOnNextPoll = true;
    notifyTeaReconnect();
    const deadline = Date.now() + 3_000;
    while (!useTeaHouse.getState().ready && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(useTeaHouse.getState().ready, true, "Reconnect poll must unlock using preserved X25519 private key");
    assert.equal(useTeaHouse.getState().vaultLocked, false);
    assert.equal(useTeaHouse.getState().identity?.identityId, primaryKeys.identityId);
    assert.equal(useTeaHouse.getState().vaultSyncKey, primarySyncKey);
    assert.equal(grantRequestCount, 1, "Must NOT recreate engine or issue duplicate grant request on reconnect");
  } finally {
    useAssistant.setState({ teaHouseEnabled: false });
    useTeaHouse.getState().reset();
    globalThis.fetch = origFetch;
  }
});
