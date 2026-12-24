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
  bytesToBase64Url,
  generateTeaDeviceGrantKeypair,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  isValidTeaX25519PublicKey,
  openTeaDeviceKeyGrant,
  sealTeaDeviceKeyGrant,
  verifyTeaDeviceKeyGrantSignature,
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
});
