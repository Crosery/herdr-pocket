/**
 * Permanent P0 Regression & 100-Trial PBT Suite (`v0.3.46-beta.15`):
 * Pure asymmetric X25519 ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519 device key grant primitives.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  TEA_DEVICE_GRANT_FAST_WAIT_MS,
  TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT,
  TEA_DEVICE_GRANT_TTL_MS,
  TEA_DEVICE_GRANT_VERSION,
  TeaHouseEngine,
  bytesToBase64Url,
  generateTeaDeviceGrantKeypair,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  isValidTeaX25519PublicKey,
  openTeaDeviceKeyGrant,
  sealTeaDeviceKeyGrant,
  sealTeaDeviceVault,
  verifyTeaDeviceKeyGrantSignature,
  type TeaKeyStorage,
  type TeaTransport,
} from "../src/index.ts";

describe("P0 Asymmetric Device Key Grant (X25519 + HKDF-SHA256 + AES-256-GCM + Ed25519)", () => {
  test("named protocol constants are non-magic semantic invariants", () => {
    assert.equal(TEA_DEVICE_GRANT_VERSION, 1);
    assert.equal(TEA_DEVICE_GRANT_TTL_MS, 10 * 60 * 1000);
    assert.equal(TEA_DEVICE_GRANT_FAST_WAIT_MS, 2_500);
    assert.equal(TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT, 16);
  });

  test("roundtrip seal -> verify -> open succeeds with forward secrecy (fresh ephemeral keypair per grant)", async () => {
    const granter = generateTeaIdentityKeys();
    const syncKey = generateTeaVaultSyncKey();
    const reqKp = generateTeaDeviceGrantKeypair();
    assert.equal(isValidTeaX25519PublicKey(reqKp.dhPublicKey), true);

    const env1 = await sealTeaDeviceKeyGrant({
      requestId: "tdg_roundtrip_000001",
      accountId: "default",
      requesterDeviceId: "dev_iphone_1",
      requesterDhPublicKey: reqKp.dhPublicKey,
      granterKeys: granter,
      vaultSyncKey: syncKey,
    });
    const env2 = await sealTeaDeviceKeyGrant({
      requestId: "tdg_roundtrip_000001",
      accountId: "default",
      requesterDeviceId: "dev_iphone_1",
      requesterDhPublicKey: reqKp.dhPublicKey,
      granterKeys: granter,
      vaultSyncKey: syncKey,
    });

    // Forward secrecy: every seal produces distinct ephemeral keypair, nonce, and ciphertext.
    assert.notEqual(env1.ephemeralDhPublicKey, env2.ephemeralDhPublicKey);
    assert.notEqual(env1.nonce, env2.nonce);
    assert.notEqual(env1.ciphertext, env2.ciphertext);

    // Zero plaintext secret leakage inside envelope JSON.
    const serialized = JSON.stringify(env1);
    assert.equal(serialized.includes(granter.signPrivateKey), false);
    assert.equal(serialized.includes(granter.dhPrivateKey), false);
    assert.equal(serialized.includes(syncKey), false);

    assert.equal(
      verifyTeaDeviceKeyGrantSignature({
        requestId: "tdg_roundtrip_000001",
        accountId: "default",
        requesterDeviceId: "dev_iphone_1",
        requesterDhPublicKey: reqKp.dhPublicKey,
        expectedGranterIdentityId: granter.identityId,
        expectedGranterSignPublicKey: granter.signPublicKey,
        envelope: env1,
      }),
      true,
    );

    const opened = await openTeaDeviceKeyGrant({
      requestId: "tdg_roundtrip_000001",
      accountId: "default",
      requesterDeviceId: "dev_iphone_1",
      requesterDhPrivateKey: reqKp.dhPrivateKey,
      requesterDhPublicKey: reqKp.dhPublicKey,
      expectedGranterIdentityId: granter.identityId,
      expectedGranterSignPublicKey: granter.signPublicKey,
      envelope: env1,
    });
    assert.ok(opened);
    assert.deepEqual(opened.identityKeys, granter);
    assert.equal(opened.vaultSyncKey, syncKey);
  });

  test("rejects tampered ciphertext, forged Ed25519 signature, cross-account, cross-device, replay, and MITM attacks 100%", async () => {
    const granter = generateTeaIdentityKeys();
    const attacker = generateTeaIdentityKeys();
    const syncKey = generateTeaVaultSyncKey();
    const reqKp = generateTeaDeviceGrantKeypair();
    const mitmKp = generateTeaDeviceGrantKeypair();

    const env = await sealTeaDeviceKeyGrant({
      requestId: "tdg_sec_attack_0001",
      accountId: "acct_alpha",
      requesterDeviceId: "dev_req_a",
      requesterDhPublicKey: reqKp.dhPublicKey,
      granterKeys: granter,
      vaultSyncKey: syncKey,
    });

    const baseOpen = {
      requestId: "tdg_sec_attack_0001",
      accountId: "acct_alpha",
      requesterDeviceId: "dev_req_a",
      requesterDhPrivateKey: reqKp.dhPrivateKey,
      requesterDhPublicKey: reqKp.dhPublicKey,
      expectedGranterIdentityId: granter.identityId,
      expectedGranterSignPublicKey: granter.signPublicKey,
    };

    // 1. Tampered ciphertext bit-flip
    const flipChar = env.ciphertext[4] === "A" ? "B" : "A";
    const tamperedCt = `${env.ciphertext.slice(0, 4)}${flipChar}${env.ciphertext.slice(5)}`;
    assert.equal(await openTeaDeviceKeyGrant({ ...baseOpen, envelope: { ...env, ciphertext: tamperedCt } }), null);

    // 2. Tampered nonce
    const flipNonce = env.nonce[0] === "A" ? "B" : "A";
    assert.equal(
      await openTeaDeviceKeyGrant({ ...baseOpen, envelope: { ...env, nonce: `${flipNonce}${env.nonce.slice(1)}` } }),
      null,
    );

    // 3. Forged signature (signed by attacker's identity key instead of expected granter)
    const attackerEnv = await sealTeaDeviceKeyGrant({
      requestId: "tdg_sec_attack_0001",
      accountId: "acct_alpha",
      requesterDeviceId: "dev_req_a",
      requesterDhPublicKey: reqKp.dhPublicKey,
      granterKeys: attacker,
      vaultSyncKey: syncKey,
    });
    assert.equal(await openTeaDeviceKeyGrant({ ...baseOpen, envelope: attackerEnv }), null);
    assert.equal(
      await openTeaDeviceKeyGrant({ ...baseOpen, envelope: { ...env, signature: attackerEnv.signature } }),
      null,
    );

    // 4. Cross-account replay
    assert.equal(
      await openTeaDeviceKeyGrant({ ...baseOpen, accountId: "acct_beta", envelope: env }),
      null,
    );

    // 5. Cross-device replay
    assert.equal(
      await openTeaDeviceKeyGrant({ ...baseOpen, requesterDeviceId: "dev_req_b", envelope: env }),
      null,
    );

    // 6. Cross-requestId replay
    assert.equal(
      await openTeaDeviceKeyGrant({ ...baseOpen, requestId: "tdg_sec_attack_0002", envelope: env }),
      null,
    );

    // 7. MITM: attacker opens with different requester DH keypair or swaps ephemeralDhPublicKey
    assert.equal(
      await openTeaDeviceKeyGrant({
        ...baseOpen,
        requesterDhPrivateKey: mitmKp.dhPrivateKey,
        requesterDhPublicKey: mitmKp.dhPublicKey,
        envelope: env,
      }),
      null,
    );
    assert.equal(
      await openTeaDeviceKeyGrant({
        ...baseOpen,
        envelope: { ...env, ephemeralDhPublicKey: mitmKp.dhPublicKey },
      }),
      null,
    );

    // 8. Low-order all-zero X25519 key & public-URL-derived vaultSyncKey rejected at seal
    const zeroKey = bytesToBase64Url(new Uint8Array(32));
    assert.equal(isValidTeaX25519PublicKey(zeroKey), false);
    await assert.rejects(() =>
      sealTeaDeviceKeyGrant({
        requestId: "tdg_zero_000001",
        accountId: "default",
        requesterDeviceId: "dev_x",
        requesterDhPublicKey: zeroKey,
        granterKeys: granter,
        vaultSyncKey: syncKey,
      }),
    );
    await assert.rejects(() =>
      sealTeaDeviceKeyGrant({
        requestId: "tdg_pubsec_0001",
        accountId: "default",
        requesterDeviceId: "dev_x",
        requesterDhPublicKey: reqKp.dhPublicKey,
        granterKeys: granter,
        vaultSyncKey: "herdr-tea-vault-default::https://pocket.example.com",
      }),
    );
  });

  test("100-trial property-based test: arbitrary identities, devices, accounts roundtrip cleanly with strict isolation", async () => {
    const TRIALS = 100;
    let prevEnv: Awaited<ReturnType<typeof sealTeaDeviceKeyGrant>> | null = null;
    for (let i = 0; i < TRIALS; i += 1) {
      const granter = generateTeaIdentityKeys();
      const syncKey = generateTeaVaultSyncKey();
      const reqKp = generateTeaDeviceGrantKeypair();
      const requestId = `tdg_pbt_${String(i).padStart(4, "0")}_abcdef`;
      const accountId = `acct_${i % 7}`;
      const requesterDeviceId = `dev_pbt_${i}`;

      const env = await sealTeaDeviceKeyGrant({
        requestId,
        accountId,
        requesterDeviceId,
        requesterDhPublicKey: reqKp.dhPublicKey,
        granterKeys: granter,
        vaultSyncKey: syncKey,
      });

      const opened = await openTeaDeviceKeyGrant({
        requestId,
        accountId,
        requesterDeviceId,
        requesterDhPrivateKey: reqKp.dhPrivateKey,
        requesterDhPublicKey: reqKp.dhPublicKey,
        expectedGranterIdentityId: granter.identityId,
        expectedGranterSignPublicKey: granter.signPublicKey,
        envelope: env,
      });
      assert.ok(opened, `trial ${i} failed to open valid grant`);
      assert.equal(opened.identityKeys.identityId, granter.identityId);
      assert.equal(opened.identityKeys.signPrivateKey, granter.signPrivateKey);
      assert.equal(opened.identityKeys.dhPrivateKey, granter.dhPrivateKey);
      assert.equal(opened.vaultSyncKey, syncKey);

      // Cross-trial envelope MUST NEVER verify or open under another trial's context
      if (prevEnv) {
        assert.equal(
          await openTeaDeviceKeyGrant({
            requestId,
            accountId,
            requesterDeviceId,
            requesterDhPrivateKey: reqKp.dhPrivateKey,
            requesterDhPublicKey: reqKp.dhPublicKey,
            expectedGranterIdentityId: granter.identityId,
            expectedGranterSignPublicKey: granter.signPublicKey,
            envelope: prevEnv,
          }),
          null,
          `trial ${i} must reject previous trial's envelope`,
        );
      }
      prevEnv = env;
    }
  });

  test("[QA P1-2] rejects ALL RFC 7748 Curve25519 low-order points and non-canonical encodings", async () => {
    const hexVectors = [
      "0000000000000000000000000000000000000000000000000000000000000000", // 0
      "0100000000000000000000000000000000000000000000000000000000000000", // 1
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", // order-8 point A
      "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", // order-8 point B
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p - 1
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p (non-canonical)
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p + 1 (non-canonical)
      "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // 2^255 - 1 (non-canonical)
      "0000000000000000000000000000000000000000000000000000000000000080", // bit 255 set on 0
      "0900000000000000000000000000000000000000000000000000000000000080", // bit 255 set on basepoint
    ];
    const granter = generateTeaIdentityKeys();
    const syncKey = generateTeaVaultSyncKey();
    for (const hex of hexVectors) {
      const b64 = bytesToBase64Url(Uint8Array.from(Buffer.from(hex, "hex")));
      assert.equal(isValidTeaX25519PublicKey(b64), false, `Must reject RFC 7748 bad key ${hex.slice(0, 12)}`);
      await assert.rejects(() =>
        sealTeaDeviceKeyGrant({
          requestId: "tdg_rfc7748_0001",
          accountId: "default",
          requesterDeviceId: "dev_bad",
          requesterDhPublicKey: b64,
          granterKeys: granter,
          vaultSyncKey: syncKey,
        }),
      );
      assert.equal(
        verifyTeaDeviceKeyGrantSignature({
          requestId: "tdg_rfc7748_0001",
          accountId: "default",
          requesterDeviceId: "dev_bad",
          requesterDhPublicKey: b64,
          expectedGranterIdentityId: granter.identityId,
          expectedGranterSignPublicKey: granter.signPublicKey,
          envelope: {
            version: 1,
            requestId: "tdg_rfc7748_0001",
            accountId: "default",
            requesterDeviceId: "dev_bad",
            requesterDhPublicKey: b64,
            granterIdentityId: granter.identityId,
            ephemeralDhPublicKey: b64,
            nonce: bytesToBase64Url(new Uint8Array(12)),
            ciphertext: bytesToBase64Url(new Uint8Array(32)),
            aad: `devgrant:v1:tdg_rfc7748_0001:default:dev_bad:${granter.identityId}:${b64}:${b64}`,
            signature: bytesToBase64Url(new Uint8Array(64)),
          },
        }),
        false,
      );
    }
  });

  test("[QA P1-1] TeaHouseEngine reuses unexpired grant on repeat init(), renews on 404/410 & TTL expiry, and serializes slow identity_reset storage delete", async () => {
    const granter = generateTeaIdentityKeys();
    const syncKey = generateTeaVaultSyncKey();
    const sealed = await sealTeaDeviceVault(syncKey, "default", granter, 1);

    let grantSeq = 0;
    let grantTtlMs = 60_000;
    let return410OnPoll = false;
    const requestedIds: string[] = [];

    const transport: TeaTransport = {
      async request<T>(reqPath: string, opts?: { method?: string }): Promise<T> {
        const method = opts?.method ?? "GET";
        if (reqPath.startsWith("/v1/tea/vault") && method === "GET") {
          return {
            vault: { accountId: "default", ...sealed, updatedAt: Date.now() },
            identity: {
              identityId: granter.identityId,
              accountId: "default",
              displayName: "Granter",
              signPublicKey: granter.signPublicKey,
              dhPublicKey: granter.dhPublicKey,
              fingerprint: granter.fingerprint,
              createdAt: 1,
              updatedAt: 1,
            },
            hasSocialData: true,
            peerCount: 1,
            roomCount: 1,
            groupCount: 0,
            messageCount: 1,
            boundDeviceNames: ["Granter Mac"],
          } as T;
        }
        if (reqPath === "/v1/tea/device-grants/request" && method === "POST") {
          const id = `tdg_reuse_test_${++grantSeq}_abcdef`;
          requestedIds.push(id);
          return {
            requestId: id,
            expiresAt: Date.now() + grantTtlMs,
            onlineBoundDeviceCount: 0,
            onlineBoundDeviceNames: [],
          } as T;
        }
        if (reqPath.startsWith("/v1/tea/device-grants/") && method === "GET") {
          if (return410OnPoll) {
            const err = new Error("expired") as Error & { status?: number };
            err.status = 410;
            throw err;
          }
          return {
            requestId: requestedIds[requestedIds.length - 1]!,
            status: "pending",
            expiresAt: Date.now() + grantTtlMs,
          } as T;
        }
        if (reqPath === "/v1/tea/identity" && method === "POST") {
          return {
            identity: {
              identityId: granter.identityId,
              accountId: "default",
              displayName: "Granter",
              signPublicKey: granter.signPublicKey,
              dhPublicKey: granter.dhPublicKey,
              fingerprint: granter.fingerprint,
              createdAt: 1,
              updatedAt: 1,
            },
            vault: { accountId: "default", ...sealed, updatedAt: Date.now() },
          } as T;
        }
        if (reqPath === "/v1/tea/bootstrap") {
          return { identity: null, peers: [], rooms: [] } as T;
        }
        return {} as T;
      },
    };

    const backing = new Map<string, string>();
    let releaseSlowRemove: (() => void) | null = null;
    const storage: TeaKeyStorage = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => { backing.set(k, v); },
      removeItem: async (k) => {
        if (releaseSlowRemove) {
          await new Promise<void>((res) => {
            const orig = releaseSlowRemove!;
            releaseSlowRemove = () => { orig(); res(); };
          });
        }
        backing.delete(k);
      },
    };

    const engine = new TeaHouseEngine({
      transport,
      deviceId: "dev_waiter",
      accountId: "default",
      pairSecret: generateTeaVaultSyncKey(),
      storage,
      autoHealEmptyShell: true,
    });
    try {
      // 1. First init creates grant #1; repeat init while unexpired MUST reuse grant #1!
      await assert.rejects(() => engine.init());
      assert.equal(requestedIds.length, 1);
      await assert.rejects(() => engine.init());
      assert.equal(requestedIds.length, 1, "Repeat init() must reuse unexpired activePendingGrant");

      // 2. Relay returns 410 on pollPendingDeviceGrant() -> clears dead session and requests grant #2
      return410OnPoll = true;
      grantTtlMs = 1_050;
      await engine.pollPendingDeviceGrant();
      assert.equal(requestedIds.length, 2, "410 gone on poll must trigger fresh grant request");

      // 3. Automatic TTL renewal timer fires after ~1.05s -> requests grant #3 automatically!
      return410OnPoll = false;
      grantTtlMs = 60_000;
      const deadline = Date.now() + 2_500;
      while (requestedIds.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(requestedIds.length >= 3, "TTL renewal timer must auto-renew expired pending grant");

      // 4. Slow async identity_reset storage.removeItem() MUST NOT wipe keys written by newer epoch!
      releaseSlowRemove = () => {};
      const slowResetP = engine.handleServerFrame({
        type: "tea_event",
        event: { kind: "identity_reset", accountId: "default", byDeviceId: "other_dev", resetAt: Date.now() },
      });
      await new Promise((r) => setTimeout(r, 15));
      // Unlock with correct syncKey (advances stateEpoch and queues setItem after/past stale remove)
      const unlockP = engine.rekeyVault(syncKey);
      releaseSlowRemove?.();
      releaseSlowRemove = null;
      await Promise.all([slowResetP, unlockP]);
      const savedRaw = backing.get("herdr.tea.keys.v1.default");
      assert.ok(savedRaw && savedRaw.includes(granter.identityId), "New keys must survive slow identity_reset delete");
    } finally {
      engine.dispose();
    }
  });
});
