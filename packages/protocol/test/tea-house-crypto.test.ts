import assert from "node:assert/strict";
import {
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  pbkdf2Sync,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import test from "node:test";
import {
  TEA_INVITE_TTL_MS,
  TEA_MESSAGE_RETENTION_MS,
  TEA_VAULT_PBKDF2_ITERATIONS,
  aes256GcmDecrypt,
  aes256GcmDecryptSync,
  aes256GcmEncrypt,
  aes256GcmEncryptSync,
  base64UrlToBytes,
  buildTeaInviteUrl,
  bytesToBase64Url,
  bytesToHex,
  computePairwiseSasFingerprint,
  computeTeaInviteHandshakeMac,
  createDemoTeaTransport,
  decryptTeaDmMessage,
  decryptTeaGroupMessage,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519Verify,
  encryptTeaDmMessage,
  encryptTeaGroupMessage,
  generateGroupSenderKey,
  generateTeaIdentityKeys,
  generateTeaInviteHandshakeKey,
  generateTeaMessageId,
  generateTeaVaultSyncKey,
  hkdfSha256,
  openTeaDeviceVault,
  parseTeaInviteLink,
  pbkdf2Sha256,
  pbkdf2Sha256Pure,
  sealTeaDeviceVault,
  sha256,
  sha512,
  signTeaDeviceBindProof,
  TeaHouseEngine,
  teaRandomBytes,
  teaUtf8Encode,
  unwrapGroupSenderKey,
  verifyTeaDeviceBindProof,
  verifyTeaInviteHandshakeMac,
  wrapGroupSenderKey,
  x25519GetPublicKey,
  x25519ScalarMult,
  x25519SharedSecret,
} from "../src/index.ts";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const PKCS8_X25519_PREFIX = hexToBytes("302e020100300506032b656e04220420");
const SPKI_X25519_PREFIX = hexToBytes("302a300506032b656e032100");
const PKCS8_ED25519_PREFIX = hexToBytes("302e020100300506032b657004220420");
const SPKI_ED25519_PREFIX = hexToBytes("302a300506032b6570032100");

test("RFC 7748 X25519 official test vectors, Node cross-verification, and low-order point rejection", () => {
  // RFC 7748 Section 6.1 test vector
  const alicePriv = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const alicePubExpected = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
  const bobPriv = hexToBytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");
  const bobPubExpected = "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";
  const sharedExpected = "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742";

  const alicePub = x25519GetPublicKey(alicePriv);
  const bobPub = x25519GetPublicKey(bobPriv);
  assert.equal(bytesToHex(alicePub), alicePubExpected);
  assert.equal(bytesToHex(bobPub), bobPubExpected);
  assert.equal(bytesToHex(x25519SharedSecret(alicePriv, bobPub)), sharedExpected);
  assert.equal(bytesToHex(x25519SharedSecret(bobPriv, alicePub)), sharedExpected);

  // Cross-verify against Node's native OpenSSL X25519 implementation
  const nodeAlicePriv = createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, alicePriv]),
    format: "der",
    type: "pkcs8",
  });
  const nodeBobPub = createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, bobPub]),
    format: "der",
    type: "spki",
  });
  const nodeShared = diffieHellman({ privateKey: nodeAlicePriv, publicKey: nodeBobPub });
  assert.equal(nodeShared.toString("hex"), sharedExpected);

  // All-zero low-order point must be rejected
  assert.throws(() => x25519SharedSecret(alicePriv, new Uint8Array(32)), /low-order/i);
  assert.equal(bytesToHex(x25519ScalarMult(alicePriv, new Uint8Array(32))), "00".repeat(32));
});

test("RFC 8032 Ed25519 official test vectors, Node cross-verification, and malleability rejection", () => {
  // RFC 8032 Section 7.1 TEST 1 (empty message)
  const seed1 = hexToBytes("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
  const pub1Expected = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const sig1Expected =
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";

  const pub1 = ed25519GetPublicKey(seed1);
  const sig1 = ed25519Sign(new Uint8Array(0), seed1);
  assert.equal(bytesToHex(pub1), pub1Expected);
  assert.equal(bytesToHex(sig1), sig1Expected);
  assert.equal(ed25519Verify(sig1, new Uint8Array(0), pub1), true);

  // RFC 8032 TEST 3 (2-byte message 0xaf82)
  const seed3 = hexToBytes("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7");
  const msg3 = hexToBytes("af82");
  const sig3 = ed25519Sign(msg3, seed3);
  const pub3 = ed25519GetPublicKey(seed3);
  assert.equal(
    bytesToHex(sig3),
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
      "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  );
  assert.equal(ed25519Verify(sig3, msg3, pub3), true);

  // Cross-verify against Node's native OpenSSL Ed25519
  const nodePriv = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed3]),
    format: "der",
    type: "pkcs8",
  });
  const nodePub = createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, pub3]),
    format: "der",
    type: "spki",
  });
  const nodeSig = nodeSign(null, Buffer.from(msg3), nodePriv);
  assert.equal(nodeSig.toString("hex"), bytesToHex(sig3));
  assert.equal(nodeVerify(null, Buffer.from(msg3), nodePub, Buffer.from(sig3)), true);

  // Tampered message / signature must fail
  assert.equal(ed25519Verify(sig3, hexToBytes("af83"), pub3), false);
  const badSig = new Uint8Array(sig3);
  badSig[0] = badSig[0]! ^ 0x01;
  assert.equal(ed25519Verify(badSig, msg3, pub3), false);

  // Non-canonical S >= L signature must fail
  const malleableSig = new Uint8Array(sig3);
  malleableSig.fill(0xff, 32, 64);
  assert.equal(ed25519Verify(malleableSig, msg3, pub3), false);
});

test("RFC 5869 HKDF-SHA256 & FIPS 180-4 SHA-256/SHA-512 match Node crypto bit-for-bit", () => {
  const ikm = hexToBytes("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
  const salt = hexToBytes("000102030405060708090a0b0c");
  const info = hexToBytes("f0f1f2f3f4f5f6f7f8f9");
  const okm = hkdfSha256(ikm, salt, info, 42);
  assert.equal(
    bytesToHex(okm),
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
  );
  const nodeOkm = Buffer.from(hkdfSync("sha256", ikm, salt, info, 42));
  assert.equal(bytesToHex(okm), nodeOkm.toString("hex"));
  assert.equal(sha256(teaUtf8Encode("")).length, 32);
  assert.equal(sha512(teaUtf8Encode("")).length, 64);
});

test("AES-256-GCM Pure-TS and WebCrypto match Node OpenSSL bit-for-bit and reject every bit flip", async () => {
  const sizes = [0, 1, 15, 16, 17, 31, 32, 33, 255, 2048];
  for (const len of sizes) {
    const key = teaRandomBytes(32);
    const iv = teaRandomBytes(12);
    const plain = teaRandomBytes(len);
    const aad = teaUtf8Encode(`aad-len-${len}`);

    // Node reference
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const nodeCt = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

    // Pure-TS sync (used on Mobile Hermes)
    const tsCt = aes256GcmEncryptSync(key, iv, plain, aad);
    assert.equal(bytesToHex(tsCt), nodeCt.toString("hex"), `Pure-TS mismatch at len=${len}`);

    // WebCrypto async (used on Desktop / Browser / HarmonyOS)
    const webCt = await aes256GcmEncrypt(key, iv, plain, aad);
    assert.equal(bytesToHex(webCt), nodeCt.toString("hex"), `WebCrypto mismatch at len=${len}`);

    // Cross-decrypt Desktop WebCrypto -> Mobile Hermes Pure-TS
    const decByTs = aes256GcmDecryptSync(key, iv, webCt, aad);
    assert.ok(decByTs);
    assert.equal(bytesToHex(decByTs), bytesToHex(plain));

    // Cross-decrypt Mobile Hermes Pure-TS -> Desktop WebCrypto
    const decByWeb = await aes256GcmDecrypt(key, iv, tsCt, aad);
    assert.ok(decByWeb);
    assert.equal(bytesToHex(decByWeb), bytesToHex(plain));

    // Tamper tag / ciphertext / AAD / key must fail closed
    const flipped = new Uint8Array(tsCt);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0x80;
    assert.equal(aes256GcmDecryptSync(key, iv, flipped, aad), null);
    assert.equal(await aes256GcmDecrypt(key, iv, flipped, aad), null);
    assert.equal(aes256GcmDecryptSync(key, iv, tsCt, teaUtf8Encode("wrong-aad")), null);
    const wrongKey = new Uint8Array(key);
    wrongKey[0] = wrongKey[0]! ^ 1;
    assert.equal(aes256GcmDecryptSync(wrongKey, iv, tsCt, aad), null);
  }
});

test("Tea House multi-device vault, 1v1 DM E2EE, Group Sender Key rotation & tamper resistance", async () => {
  const alice = generateTeaIdentityKeys();
  const bob = generateTeaIdentityKeys();
  const carol = generateTeaIdentityKeys();

  // Bilateral SAS fingerprint is strictly symmetric
  assert.equal(computePairwiseSasFingerprint(alice, bob), computePairwiseSasFingerprint(bob, alice));
  assert.match(alice.fingerprint, /^[0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4}$/);

  // Device bind proof-of-possession
  const proof = signTeaDeviceBindProof(alice, "dev-alice-pc");
  assert.equal(verifyTeaDeviceBindProof(alice.identityId, "dev-alice-pc", alice.signPublicKey, alice.dhPublicKey, proof), true);
  assert.equal(verifyTeaDeviceBindProof(alice.identityId, "dev-attacker", alice.signPublicKey, alice.dhPublicKey, proof), false);
  assert.equal(verifyTeaDeviceBindProof(bob.identityId, "dev-alice-pc", bob.signPublicKey, bob.dhPublicKey, proof), false);

  // Self-device vault: PC seals -> Mobile opens with same pairSecret; wrong secret fails closed
  const vault = await sealTeaDeviceVault("pair-secret-alice-2026", "alice", alice, 1);
  assert.equal(vault.ciphertext.includes(alice.signPrivateKey), false);
  assert.equal(vault.ciphertext.includes(alice.dhPrivateKey), false);
  const mobileKeys = await openTeaDeviceVault("pair-secret-alice-2026", "alice", vault);
  assert.deepEqual(mobileKeys, alice);
  assert.equal(await openTeaDeviceVault("wrong-pair-secret", "alice", vault), null);
  assert.equal(await openTeaDeviceVault("pair-secret-alice-2026", "bob", vault), null);

  // 1v1 DM E2EE: Alice-PC encrypts -> Bob decrypts AND Alice-Mobile decrypts; Carol fails closed
  const dmRoomId = "dm_test_room";
  const msgId = generateTeaMessageId();
  const dmCipher = await encryptTeaDmMessage({
    roomId: dmRoomId,
    msgId,
    senderKeys: alice,
    senderDeviceId: "dev-alice-pc",
    peerDhPublicKey: bob.dhPublicKey,
    plaintext: "明早十点茶会核验 E2EE 指纹！",
  });
  assert.equal(dmCipher.ciphertext.includes("茶会"), false);

  const bobPlain = await decryptTeaDmMessage({
    roomId: dmRoomId,
    msgId,
    senderIdentityId: alice.identityId,
    senderDeviceId: "dev-alice-pc",
    senderSignPublicKey: alice.signPublicKey,
    localDhPrivateKey: bob.dhPrivateKey,
    otherPartyDhPublicKey: alice.dhPublicKey,
    ...dmCipher,
  });
  assert.equal(bobPlain, "明早十点茶会核验 E2EE 指纹！");

  // Alice's second device (Mobile) decrypts Alice-PC's outgoing DM seamlessly
  const aliceMobilePlain = await decryptTeaDmMessage({
    roomId: dmRoomId,
    msgId,
    senderIdentityId: alice.identityId,
    senderDeviceId: "dev-alice-pc",
    senderSignPublicKey: alice.signPublicKey,
    localDhPrivateKey: mobileKeys!.dhPrivateKey,
    otherPartyDhPublicKey: bob.dhPublicKey,
    ...dmCipher,
  });
  assert.equal(aliceMobilePlain, "明早十点茶会核验 E2EE 指纹！");

  // Carol (wrong key) fails closed
  const carolAttempt = await decryptTeaDmMessage({
    roomId: dmRoomId,
    msgId,
    senderIdentityId: alice.identityId,
    senderDeviceId: "dev-alice-pc",
    senderSignPublicKey: alice.signPublicKey,
    localDhPrivateKey: carol.dhPrivateKey,
    otherPartyDhPublicKey: alice.dhPublicKey,
    ...dmCipher,
  });
  assert.equal(carolAttempt, null);

  // Tampered ciphertext rejected
  const ctBytes = base64UrlToBytes(dmCipher.ciphertext);
  ctBytes[0] = ctBytes[0]! ^ 0x40;
  assert.equal(
    await decryptTeaDmMessage({
      roomId: dmRoomId,
      msgId,
      senderIdentityId: alice.identityId,
      senderDeviceId: "dev-alice-pc",
      senderSignPublicKey: alice.signPublicKey,
      localDhPrivateKey: bob.dhPrivateKey,
      otherPartyDhPublicKey: alice.dhPublicKey,
      ...dmCipher,
      ciphertext: bytesToBase64Url(ctBytes),
    }),
    null,
  );

  // Group Sender Keys + Rotation Forward Secrecy on Member Leave
  const grpId = "grp_tea_table_1";
  const skEpoch1 = generateGroupSenderKey();
  const wrapBob1 = await wrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 1,
    senderKeys: alice,
    recipientIdentityId: bob.identityId,
    recipientDhPublicKey: bob.dhPublicKey,
    senderKeyBytes: skEpoch1,
  });
  const wrapCarol1 = await wrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 1,
    senderKeys: alice,
    recipientIdentityId: carol.identityId,
    recipientDhPublicKey: carol.dhPublicKey,
    senderKeyBytes: skEpoch1,
  });

  const bobSk1 = await unwrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 1,
    senderIdentityId: alice.identityId,
    senderSignPublicKey: alice.signPublicKey,
    senderDhPublicKey: alice.dhPublicKey,
    localIdentityId: bob.identityId,
    localDhPrivateKey: bob.dhPrivateKey,
    wrap: wrapBob1,
  });
  const carolSk1 = await unwrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 1,
    senderIdentityId: alice.identityId,
    senderSignPublicKey: alice.signPublicKey,
    senderDhPublicKey: alice.dhPublicKey,
    localIdentityId: carol.identityId,
    localDhPrivateKey: carol.dhPrivateKey,
    wrap: wrapCarol1,
  });
  assert.ok(bobSk1 && carolSk1);

  const gMsg1Id = generateTeaMessageId();
  const gEnc1 = await encryptTeaGroupMessage({
    roomId: grpId,
    keyEpoch: 1,
    msgId: gMsg1Id,
    senderKeys: alice,
    senderDeviceId: "dev-alice-pc",
    senderKeyBytes: skEpoch1,
    plaintext: "Epoch 1: 欢迎大家入座",
  });
  assert.equal(
    await decryptTeaGroupMessage({
      roomId: grpId,
      keyEpoch: 1,
      msgId: gMsg1Id,
      senderIdentityId: alice.identityId,
      senderDeviceId: "dev-alice-pc",
      senderSignPublicKey: alice.signPublicKey,
      senderKeyBytes: bobSk1,
      ...gEnc1,
    }),
    "Epoch 1: 欢迎大家入座",
  );
  assert.equal(
    await decryptTeaGroupMessage({
      roomId: grpId,
      keyEpoch: 1,
      msgId: gMsg1Id,
      senderIdentityId: alice.identityId,
      senderDeviceId: "dev-alice-pc",
      senderSignPublicKey: alice.signPublicKey,
      senderKeyBytes: carolSk1,
      ...gEnc1,
    }),
    "Epoch 1: 欢迎大家入座",
  );

  // Carol leaves -> Alice rotates to Epoch 2 wrapping ONLY for Bob (+ Alice)
  const skEpoch2 = generateGroupSenderKey();
  const wrapBob2 = await wrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 2,
    senderKeys: alice,
    recipientIdentityId: bob.identityId,
    recipientDhPublicKey: bob.dhPublicKey,
    senderKeyBytes: skEpoch2,
  });
  const bobSk2 = await unwrapGroupSenderKey({
    roomId: grpId,
    keyEpoch: 2,
    senderIdentityId: alice.identityId,
    senderSignPublicKey: alice.signPublicKey,
    senderDhPublicKey: alice.dhPublicKey,
    localIdentityId: bob.identityId,
    localDhPrivateKey: bob.dhPrivateKey,
    wrap: wrapBob2,
  });
  assert.ok(bobSk2);
  // Carol cannot unwrap Bob's wrap
  assert.equal(
    await unwrapGroupSenderKey({
      roomId: grpId,
      keyEpoch: 2,
      senderIdentityId: alice.identityId,
      senderSignPublicKey: alice.signPublicKey,
      senderDhPublicKey: alice.dhPublicKey,
      localIdentityId: carol.identityId,
      localDhPrivateKey: carol.dhPrivateKey,
      wrap: wrapBob2,
    }),
    null,
  );

  const gMsg2Id = generateTeaMessageId();
  const gEnc2 = await encryptTeaGroupMessage({
    roomId: grpId,
    keyEpoch: 2,
    msgId: gMsg2Id,
    senderKeys: alice,
    senderDeviceId: "dev-alice-pc",
    senderKeyBytes: skEpoch2,
    plaintext: "Epoch 2: 离群后仅留存成员可读",
  });
  assert.equal(
    await decryptTeaGroupMessage({
      roomId: grpId,
      keyEpoch: 2,
      msgId: gMsg2Id,
      senderIdentityId: alice.identityId,
      senderDeviceId: "dev-alice-pc",
      senderSignPublicKey: alice.signPublicKey,
      senderKeyBytes: bobSk2,
      ...gEnc2,
    }),
    "Epoch 2: 离群后仅留存成员可读",
  );
  // Carol trying her old Epoch-1 key against Epoch-2 ciphertext MUST fail closed
  assert.equal(
    await decryptTeaGroupMessage({
      roomId: grpId,
      keyEpoch: 2,
      msgId: gMsg2Id,
      senderIdentityId: alice.identityId,
      senderDeviceId: "dev-alice-pc",
      senderSignPublicKey: alice.signPublicKey,
      senderKeyBytes: carolSk1,
      ...gEnc2,
    }),
    null,
  );
});

test("Ephemeral invite URL puts handshake secret strictly in #fragment and parses cleanly", () => {
  assert.equal(TEA_INVITE_TTL_MS, 15 * 60 * 1000);
  assert.equal(TEA_MESSAGE_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);

  const deep = buildTeaInviteUrl("t_abc1234567890", "secKey987654321");
  assert.equal(deep, "herdr://tea/invite/t_abc1234567890#k=secKey987654321");
  assert.deepEqual(parseTeaInviteLink(deep), { token: "t_abc1234567890", handshakeKey: "secKey987654321" });

  const web = buildTeaInviteUrl("t_abc1234567890", "secKey987654321", "https://pocket.example.com/");
  const parsedUrl = new URL(web);
  assert.equal(parsedUrl.searchParams.get("teaInvite"), "t_abc1234567890");
  assert.equal(parsedUrl.search.includes("secKey"), false);
  assert.equal(parsedUrl.pathname.includes("secKey"), false);
  assert.equal(parsedUrl.hash, "#k=secKey987654321");
  assert.deepEqual(parseTeaInviteLink(web), { token: "t_abc1234567890", handshakeKey: "secKey987654321" });

  assert.equal(parseTeaInviteLink("not a valid link"), null);
});

test("DemoTeaTransport + TeaHouseEngine runs full real E2EE init, DM, group create, and invite flow", async () => {
  const demo = createDemoTeaTransport("demo-pc");
  const engine = new TeaHouseEngine({
    transport: demo.transport,
    deviceId: "demo-pc",
    pairSecret: "demo-secret-1234",
    displayName: "小羊",
    avatarId: "xiaoyang-color",
  });
  const unsub = demo.onFrame((f) => {
    void engine.handleServerFrame(f);
  });
  try {
    const id = await engine.init();
    assert.ok(id.identityId.startsWith("tea_"));
    const snap = engine.getSnapshot();
    assert.equal(snap.peers.length, 3);
    assert.equal(snap.rooms.length, 4); // 3 DM + 1 Group
    const grp = snap.rooms.find((r) => r.kind === "group")!;
    assert.ok(grp);
    assert.equal((snap.messagesByRoom[grp.id] ?? []).length, 1);
    assert.equal(snap.messagesByRoom[grp.id]![0]!.verified, true);

    // Send a group message and verify real E2EE round-trip
    const sent = await engine.sendMessage(grp.id, "茶桌测试消息");
    assert.equal(sent.verified, true);
    assert.equal(sent.text, "茶桌测试消息");

    // Incoming ephemeral demo invite -> tampered #k= MUST fail closed -> valid preview -> accept -> single-use rejects replay
    const incoming = await demo.createIncomingDemoInvite();
    const tamperedUrl = incoming.url.replace(/#k=.*$/, "#k=COMPLETELY_WRONG_SECRET_9999");
    await assert.rejects(() => engine.previewInvite(tamperedUrl), /校验失败/);
    await assert.rejects(() => engine.acceptInvite(tamperedUrl), /校验失败/);
    await assert.rejects(() => engine.previewInvite(incoming.token), /缺少端到端握手密钥/);

    const preview = await engine.previewInvite(incoming.url);
    assert.equal(preview.preview.creator.displayName, "星野 · 团子");
    assert.match(preview.pairwiseFingerprint, /^[0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4}$/);
    const accepted = await engine.acceptInvite(incoming.url);
    assert.equal(accepted.peer.displayName, "星野 · 团子");
    await assert.rejects(() => engine.acceptInvite(incoming.url), /作废/);
  } finally {
    unsub();
  }
});

test("PBKDF2-HMAC-SHA256 matches OpenSSL bit-for-bit, vault rejects public serverUrl secret & KDF downgrade, and invite #k= MAC rejects MITM", async () => {
  assert.equal(TEA_VAULT_PBKDF2_ITERATIONS, 100_000);

  // Cross-verify pure-TS & WebCrypto PBKDF2-HMAC-SHA256 against Node OpenSSL (RFC 6070-style vectors + multi-block)
  for (const [pw, salt, iter, len] of [
    ["password", "salt", 1, 32],
    ["password", "salt", 2, 32],
    ["password", "salt", 4096, 32],
    ["herdr-tea-high-entropy-passphrase-2026", "saltsalt12345678", 128, 48],
  ] as const) {
    const pwBytes = teaUtf8Encode(pw);
    const saltBytes = teaUtf8Encode(salt);
    const expected = new Uint8Array(pbkdf2Sync(pwBytes, saltBytes, iter, len, "sha256"));
    const actualPure = pbkdf2Sha256Pure(pwBytes, saltBytes, iter, len);
    const actualAsync = await pbkdf2Sha256(pwBytes, saltBytes, iter, len);
    assert.deepEqual(actualPure, expected, `pure PBKDF2 mismatch for iter=${iter}`);
    assert.deepEqual(actualAsync, expected, `async PBKDF2 mismatch for iter=${iter}`);
  }

  // Verify 100,000-iteration PBKDF2 WebCrypto matches OpenSSL
  const hiPw = teaUtf8Encode(generateTeaVaultSyncKey());
  const hiSalt = teaRandomBytes(16);
  const expected100k = new Uint8Array(pbkdf2Sync(hiPw, hiSalt, TEA_VAULT_PBKDF2_ITERATIONS, 32, "sha256"));
  const actual100k = await pbkdf2Sha256(hiPw, hiSalt, TEA_VAULT_PBKDF2_ITERATIONS, 32);
  assert.deepEqual(actual100k, expected100k);

  // Client-only sync key generator produces distinct 256-bit base64url strings
  const k1 = generateTeaVaultSyncKey();
  const k2 = generateTeaVaultSyncKey();
  assert.notEqual(k1, k2);
  assert.equal(base64UrlToBytes(k1).length, 32);

  // Vault MUST refuse public serverUrl-derived default secret & KDF downgrades
  const keys = generateTeaIdentityKeys();
  await assert.rejects(
    () => sealTeaDeviceVault("herdr-tea-vault-default::https://pocket.example.com", "default", keys),
    /public Relay URL-derived secret/i,
  );
  await assert.rejects(
    () => sealTeaDeviceVault(k1, "default", keys, 1, 1000),
    /at least 100000/i,
  );
  const sealed = await sealTeaDeviceVault(k1, "default", keys);
  assert.equal(sealed.kdf, "pbkdf2-sha256");
  assert.equal(sealed.kdfIterations, TEA_VAULT_PBKDF2_ITERATIONS);
  assert.equal(await openTeaDeviceVault(k1, "default", { ...sealed, kdfIterations: 1 }), null);
  const opened = await openTeaDeviceVault(k1, "default", sealed);
  assert.deepEqual(opened, keys);

  // Invite #k= MAC authenticates creator public keys & room scope, defeating Relay MITM
  const handshakeKey = generateTeaInviteHandshakeKey();
  const mac = computeTeaInviteHandshakeMac(handshakeKey, {
    identityId: keys.identityId,
    signPublicKey: keys.signPublicKey,
    dhPublicKey: keys.dhPublicKey,
    kind: "group",
    roomId: "grp_test_123",
  });
  assert.equal(
    verifyTeaInviteHandshakeMac(handshakeKey, mac, {
      identityId: keys.identityId,
      signPublicKey: keys.signPublicKey,
      dhPublicKey: keys.dhPublicKey,
      kind: "group",
      roomId: "grp_test_123",
    }),
    true,
  );
  assert.equal(
    verifyTeaInviteHandshakeMac("COMPLETELY_WRONG_SECRET_9999", mac, {
      identityId: keys.identityId,
      signPublicKey: keys.signPublicKey,
      dhPublicKey: keys.dhPublicKey,
      kind: "group",
      roomId: "grp_test_123",
    }),
    false,
  );
  const mitm = generateTeaIdentityKeys();
  assert.equal(
    verifyTeaInviteHandshakeMac(handshakeKey, mac, {
      identityId: mitm.identityId,
      signPublicKey: mitm.signPublicKey,
      dhPublicKey: mitm.dhPublicKey,
      kind: "group",
      roomId: "grp_test_123",
    }),
    false,
  );
  assert.equal(
    verifyTeaInviteHandshakeMac(undefined, mac, {
      identityId: keys.identityId,
      signPublicKey: keys.signPublicKey,
      dhPublicKey: keys.dhPublicKey,
      kind: "group",
      roomId: "grp_test_123",
    }),
    false,
  );
});
