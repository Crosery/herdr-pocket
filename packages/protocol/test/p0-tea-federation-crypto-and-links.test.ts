/**
 * Permanent P0 Regression Suite (Track 1 `TICK-B8-1`):
 * Cross-Relay Zero-Knowledge Federation Link Helpers, Ed25519 Proofs, S2S HTTP Signing &
 * Client Engine Error Diagnostics.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS,
  TEA_FEDERATION_FANOUT_CONCURRENCY,
  TEA_FEDERATION_HUB_WATCH_RETENTION_MS,
  TEA_FEDERATION_HTTP_TIMEOUT_MS,
  TEA_FEDERATION_MAX_BODY_BYTES,
  TEA_FEDERATION_MAX_CLOCK_SKEW_MS,
  TEA_FEDERATION_NONCE_TTL_MS,
  TEA_FEDERATION_PULL_COOLDOWN_MS,
  TEA_FEDERATION_RATE_LIMIT_MAX_REQUESTS,
  TEA_FEDERATION_RATE_LIMIT_WINDOW_MS,
  TEA_MESSAGE_RETENTION_MS,
  TeaHouseEngine,
  buildTeaDeepLinkUrl,
  buildTeaInviteUrl,
  buildTeaUniversalInviteUrl,
  createDemoTeaTransport,
  encryptTeaDmMessage,
  encryptTeaGroupMessage,
  extractTeaInviteRelayBaseUrl,
  extractTeaRelayHostname,
  generateGroupSenderKey,
  generateTeaFederationKeyPair,
  generateTeaFederationNonce,
  generateTeaIdentityKeys,
  generateTeaMessageId,
  isLocalOrPrivateTeaRelayUrl,
  isSameTeaRelayBaseUrl,
  normalizeTeaRelayBaseUrl,
  parseTeaInviteLink,
  parseTeaInviteLinkWithRelay,
  signTeaFederationAcceptProof,
  signTeaFederationDelegation,
  signTeaFederationHubInviteProof,
  signTeaFederationRequest,
  verifyTeaFederationAcceptProof,
  verifyTeaFederationDelegation,
  verifyTeaFederationHubInviteProof,
  verifyTeaFederationRequest,
  verifyTeaMessageEnvelopeSignature,
  verifyTeaSenderKeyWrapSignature,
  wrapGroupSenderKey,
  type TeaTransport,
} from "../src/index.ts";

describe("P0 Track 1 Protocol: Cross-Relay Invite Link Propagation & URL Normalization", () => {
  test("centralized federation protocol constants are positive and self-consistent", () => {
    assert.equal(TEA_FEDERATION_MAX_CLOCK_SKEW_MS, 300_000);
    assert.equal(TEA_FEDERATION_NONCE_TTL_MS, 600_000);
    assert.ok(TEA_FEDERATION_NONCE_TTL_MS >= TEA_FEDERATION_MAX_CLOCK_SKEW_MS * 2);
    assert.equal(TEA_FEDERATION_HTTP_TIMEOUT_MS, 10_000);
    assert.equal(TEA_FEDERATION_MAX_BODY_BYTES, 192 * 1024);
    assert.equal(TEA_FEDERATION_PULL_COOLDOWN_MS, 2_000);
    assert.ok(TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS > 0);
    assert.ok(TEA_FEDERATION_RATE_LIMIT_WINDOW_MS > 0);
    assert.ok(TEA_FEDERATION_RATE_LIMIT_MAX_REQUESTS > 0);
    assert.ok(TEA_FEDERATION_FANOUT_CONCURRENCY >= 1);
    assert.equal(TEA_FEDERATION_HUB_WATCH_RETENTION_MS, TEA_MESSAGE_RETENTION_MS);
  });

  test("parseTeaInviteLinkWithRelay & buildTeaDeepLinkUrl round-trip all link formats while keeping parseTeaInviteLink legacy shape", () => {
    const token = "t_fed_link_1234567890ab";
    const key = "fedSecretKey_abcdef123456";
    const relayA = "https://relay-a.example.com";
    const relaySub = "https://relay-sub.example.com/pocket";

    // 1. Universal HTTPS link (root and subpath)
    const httpsRoot = buildTeaUniversalInviteUrl(`${relayA}/`, token, key);
    const httpsSub = buildTeaUniversalInviteUrl(`${relaySub}/`, token, key);
    assert.deepEqual(parseTeaInviteLinkWithRelay(httpsRoot), {
      token,
      handshakeKey: key,
      relayBaseUrl: relayA,
    });
    assert.deepEqual(parseTeaInviteLinkWithRelay(httpsSub), {
      token,
      handshakeKey: key,
      relayBaseUrl: relaySub,
    });
    // Legacy parseTeaInviteLink preserves exact enumerable { token, handshakeKey } shape
    assert.deepEqual(parseTeaInviteLink(httpsRoot), { token, handshakeKey: key });
    assert.deepEqual(parseTeaInviteLink(httpsSub), { token, handshakeKey: key });
    assert.equal(parseTeaInviteLink(httpsRoot)?.relayBaseUrl, relayA);
    assert.equal(parseTeaInviteLink(httpsSub)?.relayBaseUrl, relaySub);

    // 2. ?teaInvite= and #tea= formats
    const queryUrl = buildTeaInviteUrl(token, key, `${relayA}/`);
    assert.deepEqual(parseTeaInviteLinkWithRelay(queryUrl), {
      token,
      handshakeKey: key,
      relayBaseUrl: relayA,
    });
    assert.deepEqual(parseTeaInviteLink(queryUrl), { token, handshakeKey: key });
    assert.deepEqual(
      parseTeaInviteLinkWithRelay(`${relaySub}/?teaInvite=${token}#k=${key}`),
      { token, handshakeKey: key, relayBaseUrl: relaySub },
    );
    assert.deepEqual(
      parseTeaInviteLinkWithRelay(`${relayA}/#tea=${token}&k=${key}`),
      { token, handshakeKey: key, relayBaseUrl: relayA },
    );

    // 3. Deep link with ?relay= and client-only #k= fragment
    const deepPocket = buildTeaDeepLinkUrl(token, key, `${relaySub}/`, "herdrpocket");
    assert.equal(
      deepPocket,
      `herdrpocket://tea/invite/${token}?relay=${encodeURIComponent(relaySub)}#k=${key}`,
    );
    assert.equal(deepPocket.indexOf(`#k=${key}`) > deepPocket.indexOf("?relay="), true);
    assert.deepEqual(parseTeaInviteLinkWithRelay(deepPocket), {
      token,
      handshakeKey: key,
      relayBaseUrl: relaySub,
    });

    const deepHerdr = buildTeaDeepLinkUrl(token, key, `${relayA}:443/`, "herdr");
    assert.equal(
      deepHerdr,
      `herdr://tea/invite/${token}?relay=${encodeURIComponent(relayA)}#k=${key}`,
    );
    assert.deepEqual(parseTeaInviteLinkWithRelay(deepHerdr), {
      token,
      handshakeKey: key,
      relayBaseUrl: relayA,
    });

    // 4. Deep link without relay omits ?relay= completely
    const deepNoRelay = buildTeaDeepLinkUrl(token, key, undefined, "herdr");
    assert.equal(deepNoRelay, `herdr://tea/invite/${token}#k=${key}`);
    assert.deepEqual(parseTeaInviteLinkWithRelay(deepNoRelay), {
      token,
      handshakeKey: key,
    });
    assert.equal(extractTeaInviteRelayBaseUrl(token), null);

    // 5. Rejects credentials and non-HTTP(S) schemes in ?relay=
    assert.equal(normalizeTeaRelayBaseUrl("https://user:pass@relay.example.com"), null);
    assert.equal(normalizeTeaRelayBaseUrl("javascript:alert(1)"), null);
    assert.equal(normalizeTeaRelayBaseUrl("file:///etc/passwd"), null);
    const badRelayDeep = `herdrpocket://tea/invite/${token}?relay=${encodeURIComponent("javascript:alert(1)")}#k=${key}`;
    assert.deepEqual(parseTeaInviteLinkWithRelay(badRelayDeep), {
      token,
      handshakeKey: key,
    });
  });

  test("URL equality, clean hostname extraction & local/private detection work across IPv4/IPv6/hostnames", () => {
    assert.equal(isSameTeaRelayBaseUrl("HTTPS://Relay-A.Example.com:443/", "https://relay-a.example.com"), true);
    assert.equal(isSameTeaRelayBaseUrl("https://relay-a.example.com/sub/", "https://relay-a.example.com/sub"), true);
    assert.equal(isSameTeaRelayBaseUrl("https://relay-a.example.com", "https://relay-b.example.com"), false);
    assert.equal(isSameTeaRelayBaseUrl("http://127.0.0.1:7420", "http://127.0.0.1:7421"), false);

    assert.equal(extractTeaRelayHostname("https://Relay-A.Example.com:8443/pocket"), "relay-a.example.com");
    assert.equal(extractTeaRelayHostname("not-a-url"), null);

    // Local & private ranges
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://localhost:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://127.0.0.1:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://[::1]:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://10.0.0.8:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://172.16.0.5:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://192.168.1.50:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://169.254.169.254/latest"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://100.64.1.2:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://my-mac.local:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://[fd12:3456::1]:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("http://[::ffff:127.0.0.1]:7420"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://[64:ff9b::127.0.0.1]"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://[64:ff9b::10.0.0.1]"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://[64:ff9b::8.8.8.8]"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://[64:ff9b:1::1]"), true);
    assert.equal(isLocalOrPrivateTeaRelayUrl(""), true);

    // Public domains & IPs
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://pocket.example.com"), false);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://203.0.113.10:8443"), false);
    assert.equal(isLocalOrPrivateTeaRelayUrl("https://[2606:4700:4700::1111]"), false);
  });
});

describe("P0 Track 1 Protocol: Zero-Knowledge Federation Ed25519 Cryptography", () => {
  test("acceptProof, delegationCert, hubInviteProof, S2S HTTP request & envelope signatures verify and reject tampering", async () => {
    const bob = generateTeaIdentityKeys();
    const alice = generateTeaIdentityKeys();
    const attacker = generateTeaIdentityKeys();
    const relayBKeys = generateTeaFederationKeyPair();
    const relayAttackerKeys = generateTeaFederationKeyPair();
    const ts = 1_760_000_000_000;
    const nonce = generateTeaFederationNonce();

    // 1. Accept Proof
    const acceptInput = {
      token: "t_cross_relay_accept_12345",
      originRelayUrl: "https://relay-a.example.com",
      acceptor: {
        identityId: bob.identityId,
        signPublicKey: bob.signPublicKey,
        dhPublicKey: bob.dhPublicKey,
      },
      acceptorRelayUrl: "https://relay-b.example.com",
      timestampMs: ts,
      nonce,
    };
    const acceptSig = signTeaFederationAcceptProof({ ...acceptInput, signPrivateKey: bob.signPrivateKey });
    assert.equal(verifyTeaFederationAcceptProof({ ...acceptInput, signature: acceptSig }), true);
    assert.equal(verifyTeaFederationAcceptProof({ ...acceptInput, token: "t_tampered_12345678", signature: acceptSig }), false);
    assert.equal(
      verifyTeaFederationAcceptProof({ ...acceptInput, originRelayUrl: "https://evil.example.com", signature: acceptSig }),
      false,
    );
    assert.equal(
      verifyTeaFederationAcceptProof({ ...acceptInput, acceptorRelayUrl: "", signature: acceptSig }),
      false,
    );
    assert.equal(
      verifyTeaFederationAcceptProof({ ...acceptInput, timestampMs: ts + 1, signature: acceptSig }),
      false,
    );
    assert.equal(
      verifyTeaFederationAcceptProof({
        ...acceptInput,
        acceptor: { ...acceptInput.acceptor, identityId: attacker.identityId },
        signature: acceptSig,
      }),
      false,
    );

    // 2. Delegation Certificate
    const cert = signTeaFederationDelegation({
      identityId: bob.identityId,
      signPublicKey: bob.signPublicKey,
      signPrivateKey: bob.signPrivateKey,
      relayFedSignPublicKey: relayBKeys.signPublicKey,
      homeRelayUrl: "https://relay-b.example.com",
      issuedAt: ts,
    });
    assert.equal(
      verifyTeaFederationDelegation(cert, {
        identityId: bob.identityId,
        signPublicKey: bob.signPublicKey,
        relayFedSignPublicKey: relayBKeys.signPublicKey,
      }),
      true,
    );
    assert.equal(
      verifyTeaFederationDelegation(cert, {
        relayFedSignPublicKey: relayAttackerKeys.signPublicKey,
      }),
      false,
    );
    assert.equal(
      verifyTeaFederationDelegation({ ...cert, homeRelayUrl: "https://evil.example.com" }),
      false,
    );
    assert.equal(
      verifyTeaFederationDelegation({ ...cert, issuedAt: ts + 10 }),
      false,
    );

    // 3. Hub Create-Invite Proof
    const hubProofInput = {
      creatorIdentityId: alice.identityId,
      kind: "group" as const,
      roomId: "grp_hub_room_123456",
      handshakeMac: "hmac_placeholder_1234567890abcdef1234567890",
      ttlMs: 900_000,
      timestampMs: ts,
      nonce,
    };
    const hubProofSig = signTeaFederationHubInviteProof({
      ...hubProofInput,
      signPrivateKey: alice.signPrivateKey,
    });
    assert.equal(
      verifyTeaFederationHubInviteProof({
        ...hubProofInput,
        creatorSignPublicKey: alice.signPublicKey,
        creatorDhPublicKey: alice.dhPublicKey,
        signature: hubProofSig,
      }),
      true,
    );
    assert.equal(
      verifyTeaFederationHubInviteProof({
        ...hubProofInput,
        roomId: "grp_other_room_999999",
        creatorSignPublicKey: alice.signPublicKey,
        creatorDhPublicKey: alice.dhPublicKey,
        signature: hubProofSig,
      }),
      false,
    );
    assert.equal(
      verifyTeaFederationHubInviteProof({
        ...hubProofInput,
        creatorSignPublicKey: attacker.signPublicKey,
        creatorDhPublicKey: attacker.dhPublicKey,
        signature: hubProofSig,
      }),
      false,
    );

    // 4. S2S HTTP Request Signature
    const reqInput = {
      method: "POST",
      pathWithQuery: "/v1/tea/federation/inbox?v=1",
      bodyRaw: JSON.stringify({ kind: "message", roomId: "dm_a__b" }),
      timestampMs: ts,
      nonce,
    };
    const reqSig = signTeaFederationRequest({ ...reqInput, signPrivateKey: relayBKeys.signPrivateKey });
    assert.equal(
      verifyTeaFederationRequest({ ...reqInput, signPublicKey: relayBKeys.signPublicKey, signature: reqSig }),
      true,
    );
    assert.equal(
      verifyTeaFederationRequest({
        ...reqInput,
        method: "GET",
        signPublicKey: relayBKeys.signPublicKey,
        signature: reqSig,
      }),
      false,
    );
    assert.equal(
      verifyTeaFederationRequest({
        ...reqInput,
        pathWithQuery: "/v1/tea/federation/inbox?v=2",
        signPublicKey: relayBKeys.signPublicKey,
        signature: reqSig,
      }),
      false,
    );
    assert.equal(
      verifyTeaFederationRequest({
        ...reqInput,
        bodyRaw: JSON.stringify({ kind: "message", roomId: "dm_other" }),
        signPublicKey: relayBKeys.signPublicKey,
        signature: reqSig,
      }),
      false,
    );
    assert.equal(
      verifyTeaFederationRequest({
        ...reqInput,
        signPublicKey: relayAttackerKeys.signPublicKey,
        signature: reqSig,
      }),
      false,
    );

    // 5. Message Envelope & Group Sender Key Wrap Signature Verification (Relay Zero-Knowledge Check)
    const msgId = generateTeaMessageId();
    const dmEnc = await encryptTeaDmMessage({
      roomId: "dm_room_1",
      msgId,
      senderKeys: alice,
      senderDeviceId: "dev-alice",
      peerDhPublicKey: bob.dhPublicKey,
      plaintext: "跨中继加密消息验证",
    });
    assert.equal(
      verifyTeaMessageEnvelopeSignature({
        roomId: "dm_room_1",
        kind: "dm",
        keyEpoch: 0,
        msgId,
        senderIdentityId: alice.identityId,
        senderDeviceId: "dev-alice",
        senderSignPublicKey: alice.signPublicKey,
        ...dmEnc,
      }),
      true,
    );
    // Cross-room replay MUST fail AAD binding check
    assert.equal(
      verifyTeaMessageEnvelopeSignature({
        roomId: "dm_room_OTHER",
        kind: "dm",
        keyEpoch: 0,
        msgId,
        senderIdentityId: alice.identityId,
        senderDeviceId: "dev-alice",
        senderSignPublicKey: alice.signPublicKey,
        ...dmEnc,
      }),
      false,
    );

    const sk = generateGroupSenderKey();
    const wrap = await wrapGroupSenderKey({
      roomId: "grp_room_1",
      keyEpoch: 1,
      senderKeys: alice,
      recipientIdentityId: bob.identityId,
      recipientDhPublicKey: bob.dhPublicKey,
      senderKeyBytes: sk,
    });
    assert.equal(
      verifyTeaSenderKeyWrapSignature({
        roomId: "grp_room_1",
        keyEpoch: 1,
        senderIdentityId: alice.identityId,
        senderSignPublicKey: alice.signPublicKey,
        wrap,
      }),
      true,
    );
    assert.equal(
      verifyTeaSenderKeyWrapSignature({
        roomId: "grp_room_OTHER",
        keyEpoch: 1,
        senderIdentityId: alice.identityId,
        senderSignPublicKey: alice.signPublicKey,
        wrap,
      }),
      false,
    );

    const grpEnc = await encryptTeaGroupMessage({
      roomId: "grp_room_1",
      keyEpoch: 1,
      msgId,
      senderKeys: alice,
      senderDeviceId: "dev-alice",
      senderKeyBytes: sk,
      plaintext: "群聊跨中继验证",
    });
    assert.equal(
      verifyTeaMessageEnvelopeSignature({
        roomId: "grp_room_1",
        kind: "group",
        keyEpoch: 1,
        msgId,
        senderIdentityId: alice.identityId,
        senderDeviceId: "dev-alice",
        senderSignPublicKey: alice.signPublicKey,
        ...grpEnc,
      }),
      true,
    );
  });

  test("TeaHouseEngine surfaces crisp actionable Chinese errors in demo mode and against older Relays without federation", async () => {
    // 1. Demo mode opening remote HTTPS invite link
    const demo = createDemoTeaTransport("demo-fed-check");
    const demoEngine = new TeaHouseEngine({
      transport: demo.transport,
      deviceId: "demo-fed-check",
      pairSecret: "demo-pair-secret-2026",
    });
    await demoEngine.init();
    await assert.rejects(
      () => demoEngine.previewInvite("https://remote-relay.example.com/tea/invite/t_remote12345678#k=secretKey123456"),
      /当前处于本地演示模式，无法连接远程中继邀请/,
    );

    // 2. Older Relay returning 404 not_found for /v1/tea/invites/remote-preview
    const keys = generateTeaIdentityKeys();
    const olderRelayTransport: TeaTransport = {
      async request<T>(path: string): Promise<T> {
        if (path.startsWith("/v1/tea/vault")) {
          return {
            vault: null,
            identity: null,
            hasSocialData: false,
            peerCount: 0,
            roomCount: 0,
            groupCount: 0,
            messageCount: 0,
            boundDeviceNames: [],
          } as T;
        }
        if (path === "/v1/tea/identity") {
          return {
            identity: {
              identityId: keys.identityId,
              accountId: "default",
              displayName: "测试",
              signPublicKey: keys.signPublicKey,
              dhPublicKey: keys.dhPublicKey,
              fingerprint: keys.fingerprint,
              createdAt: 1,
              updatedAt: 1,
            },
            vault: null,
          } as T;
        }
        if (path === "/v1/tea/vault" || path === "/v1/tea/bootstrap") {
          return { identity: null, peers: [], rooms: [], vault: { version: 1 } } as T;
        }
        if (path === "/v1/tea/invites/remote-preview") {
          throw Object.assign(new Error("not found"), { status: 404, code: "not_found" });
        }
        throw Object.assign(new Error("not found"), { status: 404, code: "not_found" });
      },
    };
    const oldEngine = new TeaHouseEngine({
      transport: olderRelayTransport,
      deviceId: "old-relay-dev",
      pairSecret: "old-relay-secret-2026",
      universalInviteBaseUrl: "https://my-old-relay.example.com",
    });
    await oldEngine.init();
    await assert.rejects(
      () => oldEngine.previewInvite("https://other-relay.example.com/tea/invite/t_remote12345678#k=secretKey123456"),
      /你当前连接的中继版本暂不支持跨中继联邦，请升级中继至最新版后再试/,
    );

    // 3. Split-origin web app (webOrigin != universalInviteBaseUrl): opening `${webOrigin}/?teaInvite=...`
    // without an explicit remote `?relay=` MUST stay on local Relay rather than misrouting to webOrigin!
    let hitLocalInviteGet = false;
    let hitRemotePreviewPost = false;
    const splitOriginTransport: TeaTransport = {
      async request<T>(path: string): Promise<T> {
        if (path === "/v1/tea/invites/remote-preview") {
          hitRemotePreviewPost = true;
          throw Object.assign(new Error("remote-preview-called"), { status: 400 });
        }
        if (path.startsWith("/v1/tea/invites/t_split_local_1234")) {
          hitLocalInviteGet = true;
          throw Object.assign(new Error("invite_not_found"), { status: 404, code: "invite_not_found" });
        }
        return olderRelayTransport.request<T>(path);
      },
    };
    const splitEngine = new TeaHouseEngine({
      transport: splitOriginTransport,
      deviceId: "split-origin-dev",
      pairSecret: "split-origin-secret-2026",
      webOrigin: "http://127.0.0.1:5173",
      universalInviteBaseUrl: "http://127.0.0.1:7420",
    });
    await splitEngine.init();
    await assert.rejects(
      () => splitEngine.previewInvite("http://127.0.0.1:5173/?teaInvite=t_split_local_1234#k=secretKey123456"),
      /invite_not_found/,
    );
    assert.equal(hitLocalInviteGet, true, "Split-origin app URL must hit local /v1/tea/invites/:token");
    assert.equal(hitRemotePreviewPost, false, "Split-origin app URL must NOT misroute to remote-preview");

    // 4. Localhost/LAN alias targeting same Relay's advertised publicBaseUrl MUST stay local (no self-federation!)
    let aliasHitLocal = false;
    let aliasHitRemote = false;
    const aliasTransport: TeaTransport = {
      async request<T>(path: string): Promise<T> {
        if (path === "/v1/tea/federation/local-info") {
          return {
            federationSignPublicKey: generateTeaFederationKeyPair().signPublicKey,
            publicBaseUrl: "https://self-public.example.com",
            isLocalOrPrivate: false,
            federationHubUrl: "",
          } as T;
        }
        if (path === "/v1/tea/invites/remote-preview") {
          aliasHitRemote = true;
          throw Object.assign(new Error("remote-preview-called"), { status: 400 });
        }
        if (path.startsWith("/v1/tea/invites/t_alias_local_1234")) {
          aliasHitLocal = true;
          throw Object.assign(new Error("invite_not_found"), { status: 404, code: "invite_not_found" });
        }
        return olderRelayTransport.request<T>(path);
      },
    };
    const aliasEngine = new TeaHouseEngine({
      transport: aliasTransport,
      deviceId: "alias-self-dev",
      pairSecret: "alias-self-secret-2026",
      universalInviteBaseUrl: "http://127.0.0.1:7420",
    });
    await aliasEngine.init();
    await assert.rejects(
      () => aliasEngine.previewInvite("https://self-public.example.com/tea/invite/t_alias_local_1234#k=secretKey123456"),
      /invite_not_found/,
    );
    assert.equal(aliasHitLocal, true, "Invite matching localInfo.publicBaseUrl must use local invite endpoint");
    assert.equal(aliasHitRemote, false, "Invite matching localInfo.publicBaseUrl must NOT self-federate");
  });
});
