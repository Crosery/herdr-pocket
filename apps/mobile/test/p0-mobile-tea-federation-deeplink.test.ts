/**
 * Permanent P0 Regression Suite (Track 1 `TICK-B8-1`):
 * Mobile Tea House Cross-Relay Deep-Link `?relay=` Preservation & Expo Router Route Dispatch.
 *
 * Tests real runtime URL normalization, route reconstruction, QR scan gating, and
 * `dispatchTeaInviteDeepLinkRoute` without reading `.tsx`/`.css` source files.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  getMobileRouterReplaces,
  registerMobileTeaDeeplinkRenderHooks,
  resetMobileDeeplinkMocks,
  setMobileLinkingMock,
} from "./_teaInviteDeeplinkRenderHelper.mjs";

registerMobileTeaDeeplinkRenderHooks();

const {
  buildTeaDeepLinkUrl,
  generateTeaFederationKeyPair,
  parseTeaInviteLink,
  parseTeaInviteLinkWithRelay,
} = await import("@herdr-pocket/protocol");
const { saveToken } = await import("../src/lib/auth.ts");
const { useSettings } = await import("../src/lib/store.ts");
const {
  applyAssistantState,
  resetAssistantThreadFences,
} = await import("../src/lib/assistant.ts");
const {
  recordLastObservedIncomingUrl,
  useTeaHouse,
} = await import("../src/lib/teaHouse.ts");
const {
  TEA_SCAN_TARGET_ROUTE,
  normalizeMobileTeaInviteUrl,
  parseScannedMobileTeaInviteUrl,
  reconstructMobileTeaInviteUrl,
} = await import("../src/lib/teaHouseHelpers.ts");
const {
  dispatchTeaInviteDeepLinkRoute,
} = await import("../src/app/tea/invite/[token].tsx");

describe("P0 Track 1 Mobile: Cross-Relay ?relay= Deep-Link Preservation", () => {
  test("1. normalizeMobileTeaInviteUrl & parseScannedMobileTeaInviteUrl preserve ?relay=...#k=... and keep legacy no-relay output byte-identical", () => {
    const token = "t_mob_fed_1234567890ab";
    const key = "mobFedSecret_987654321";
    const relayA = "https://relay-a.example.com";
    const relaySub = "https://relay-a.example.com/pocket";

    // No-relay link stays byte-identical to legacy contract
    const noRelay = `herdrpocket://tea/invite/${token}#k=${key}`;
    assert.equal(normalizeMobileTeaInviteUrl(noRelay), `herdr://tea/invite/${token}#k=${key}`);

    // Cross-relay deep link preserves ?relay= AND #k=
    const withRelay = buildTeaDeepLinkUrl(token, key, relayA, "herdrpocket");
    const normWithRelay = normalizeMobileTeaInviteUrl(withRelay);
    assert.equal(
      normWithRelay,
      `herdr://tea/invite/${token}?relay=${encodeURIComponent(relayA)}#k=${key}`,
    );
    assert.deepEqual(parseTeaInviteLinkWithRelay(normWithRelay), {
      token,
      handshakeKey: key,
      relayBaseUrl: relayA,
    });

    // Subpath HTTPS universal invite URL preserves subpath relay origin through scanner
    const httpsSub = `${relaySub}/tea/invite/${token}#k=${key}`;
    assert.equal(normalizeMobileTeaInviteUrl(httpsSub), httpsSub);
    assert.equal(parseScannedMobileTeaInviteUrl(httpsSub), httpsSub);
    assert.equal(parseScannedMobileTeaInviteUrl(withRelay), normWithRelay);
    assert.deepEqual(parseTeaInviteLinkWithRelay(parseScannedMobileTeaInviteUrl(httpsSub)!), {
      token,
      handshakeKey: key,
      relayBaseUrl: relaySub,
    });

    // Scanner still rejects bare tokens, tracking numbers, and plain tea blog URLs
    assert.equal(parseScannedMobileTeaInviteUrl(token), null);
    assert.equal(parseScannedMobileTeaInviteUrl("SF12345678901234"), null);
    assert.equal(parseScannedMobileTeaInviteUrl("https://shop.example.com/tea/oolong-green-2026"), null);
  });

  test("2. reconstructMobileTeaInviteUrl preserves ?relay= from searchParam, rawUrl, candidateUrls & embedded token query", () => {
    const token = "t_reconstruct_fed_123456";
    const key = "reconstructKey_11223344";
    const relayA = "https://relay-origin.example.com/sub";
    const encodedRelay = encodeURIComponent(relayA);

    // From explicit Expo Router `relay` + `k` search params
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        k: key,
        relay: relayA,
        rawUrl: null,
        candidateUrls: [],
      }),
      `herdr://tea/invite/${token}?relay=${encodedRelay}#k=${key}`,
    );

    // Candidate URL carries #k= AND ?relay= while route params only have token
    const fullDeep = `herdrpocket://tea/invite/${token}?relay=${encodedRelay}#k=${key}`;
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        rawUrl: null,
        candidateUrls: [
          "herdrpocket://tea/invite/t_other_stale_123456?relay=https%3A%2F%2Fwrong.example.com#k=wrong12345678",
          fullDeep,
        ],
      }),
      `herdr://tea/invite/${token}?relay=${encodedRelay}#k=${key}`,
    );

    // Candidate URL has #k= only while route param carries `relay`
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        relay: relayA,
        rawUrl: `herdrpocket://tea/invite/${token}#k=${key}`,
        candidateUrls: [],
      }),
      `herdr://tea/invite/${token}?relay=${encodedRelay}#k=${key}`,
    );

    // Token param with no relay emits exact legacy form without ?relay=
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        k: key,
        rawUrl: null,
        candidateUrls: [],
      }),
      `herdr://tea/invite/${token}#k=${key}`,
    );
  });

  test("3. dispatchTeaInviteDeepLinkRoute passes ?relay= and #k= intact into useTeaHouse and routes to teahouse tab", async () => {
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "https://relay-b.example.com", deviceId: "mob-fed-route-dev" });
    resetAssistantThreadFences("server-switch");
    applyAssistantState({
      items: [],
      busy: false,
      ready: true,
      voice: false,
      reminders: [],
      settings: { confirm: "never", teaHouseEnabled: true },
    });

    const token = "t_route_cross_relay_9988";
    const key = "routeCrossKey_abcdef123";
    const relayA = "https://relay-a.example.com";
    const deepUrl = `herdrpocket://tea/invite/${token}?relay=${encodeURIComponent(relayA)}#k=${key}`;

    // Case A: OS initialURL has both ?relay= and #k=, Expo Router strips hash and passes token + relay
    setMobileLinkingMock({ initialUrl: deepUrl, liveUrl: null });
    const resA = await dispatchTeaInviteDeepLinkRoute({ token, relay: relayA, liveUrl: null });
    assert.equal(
      resA.fullUrl,
      `herdr://tea/invite/${token}?relay=${encodeURIComponent(relayA)}#k=${key}`,
    );
    assert.equal(resA.outcome, "queued");
    assert.equal(
      useTeaHouse.getState().queuedInviteLink,
      `herdr://tea/invite/${token}?relay=${encodeURIComponent(relayA)}#k=${key}`,
    );
    assert.deepEqual(parseTeaInviteLink(resA.fullUrl!), { token, handshakeKey: key });
    assert.equal(parseTeaInviteLinkWithRelay(resA.fullUrl!)?.relayBaseUrl, relayA);
    assert.deepEqual(getMobileRouterReplaces(), [TEA_SCAN_TARGET_ROUTE]);

    // Case B: Warm link observed via global Linking listener preserves ?relay= even if initialUrl is stale
    resetMobileDeeplinkMocks();
    const token2 = "t_route_warm_fed_776655";
    const key2 = "warmCrossKey_99887766";
    const relayC = "https://hub-c.example.com/tea-hub";
    const warmUrl = `herdrpocket://tea/invite/${token2}?relay=${encodeURIComponent(relayC)}#k=${key2}`;
    recordLastObservedIncomingUrl(warmUrl);
    setMobileLinkingMock({ initialUrl: deepUrl, liveUrl: null });

    const resB = await dispatchTeaInviteDeepLinkRoute({ token: token2, liveUrl: null });
    assert.equal(
      resB.fullUrl,
      `herdr://tea/invite/${token2}?relay=${encodeURIComponent(relayC)}#k=${key2}`,
    );
    assert.equal(parseTeaInviteLinkWithRelay(resB.fullUrl!)?.relayBaseUrl, relayC);
    assert.equal(resB.outcome, "queued");

    useTeaHouse.getState().reset();
  });

  test("4. P1-4 Regression: Hub 502 failure preserves federationLocalInfo & inviteError so user can clear/change Hub in 1 click", async (t) => {
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();

    const fedKey = generateTeaFederationKeyPair().signPublicKey;
    const baseUrl = "https://local-nat-stub.example.com";
    let configuredHub = "https://offline-hub.example.com";
    let savedIdentity: Record<string, unknown> | null = null;
    let savedVault: Record<string, unknown> | null = null;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlStr);
      const method = (init?.method ?? "GET").toUpperCase();
      const bodyRaw = typeof init?.body === "string" ? init.body : "";
      const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {};
      const jsonResp = (status: number, data: unknown) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (url.pathname === "/v1/tea/vault" && method === "GET") {
        return jsonResp(200, {
          vault: savedVault,
          identity: savedIdentity,
          hasSocialData: false,
          peerCount: 0,
          roomCount: 0,
          groupCount: 0,
          messageCount: 0,
          boundDeviceNames: [],
        });
      }
      if (url.pathname === "/v1/tea/vault" && method === "PUT") {
        savedVault = { ...body, updatedAt: Date.now() };
        return jsonResp(200, { vault: savedVault });
      }
      if (url.pathname === "/v1/tea/identity" && method === "POST") {
        savedIdentity = {
          identityId: "tea_mob_p1_4_identity",
          accountId: "default",
          displayName: "测试成员",
          signPublicKey: body.signPublicKey,
          dhPublicKey: body.dhPublicKey,
          fingerprint: "1111 2222 3333 4444",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        return jsonResp(200, { identity: savedIdentity, vault: savedVault });
      }
      if (url.pathname === "/v1/tea/bootstrap" && method === "GET") {
        return jsonResp(200, { identity: savedIdentity, peers: [], rooms: [] });
      }
      if (url.pathname === "/v1/tea/federation/local-info" && method === "GET") {
        return jsonResp(200, {
          federationSignPublicKey: fedKey,
          publicBaseUrl: "",
          isLocalOrPrivate: true,
          federationHubUrl: configuredHub,
        });
      }
      if (url.pathname === "/v1/tea/federation/config" && method === "PUT") {
        configuredHub = typeof body.federationHubUrl === "string" ? body.federationHubUrl.trim() : "";
        return jsonResp(200, {
          federationSignPublicKey: fedKey,
          publicBaseUrl: "",
          isLocalOrPrivate: true,
          federationHubUrl: configuredHub,
        });
      }
      if (url.pathname === "/v1/tea/invites" && method === "POST") {
        if (configuredHub) {
          return jsonResp(502, {
            error: {
              code: "federation_unreachable",
              message: "无法连接到会合中继服务，请更改或清除会合中继地址后重试",
            },
          });
        }
        const now = Date.now();
        return jsonResp(200, {
          token: "t_recovered_local_invite1",
          kind: "dm",
          handshakeMac: body.handshakeMac,
          createdAt: now,
          expiresAt: now + 900_000,
          ttlMs: 900_000,
          localOnlyWarning: true,
          creator: savedIdentity,
        });
      }
      return jsonResp(404, { error: { code: "not_found", message: "not found" } });
    }) as typeof fetch;

    t.after(() => {
      globalThis.fetch = origFetch;
      useTeaHouse.getState().reset();
    });

    await saveToken("mob-p1-4-test-token");
    useSettings.getState().set({ server: baseUrl, deviceId: "mob-p1-4-dev" });
    resetAssistantThreadFences("server-switch");
    applyAssistantState({
      items: [],
      busy: false,
      ready: true,
      voice: false,
      reminders: [],
      settings: { confirm: "never", teaHouseEnabled: true },
    });

    assert.equal(await useTeaHouse.getState().ensureInitialized(), true);
    useTeaHouse.getState().setInviteSheetScope({ kind: "dm" });

    // 1. Hub returns 502 -> createInvite rejects, stores inviteError, and RETAINS federationLocalInfo!
    await assert.rejects(
      () => useTeaHouse.getState().createInvite("dm"),
      /无法连接到会合中继服务/,
    );
    const afterFail = useTeaHouse.getState();
    assert.equal(afterFail.activeInvite, null);
    assert.match(afterFail.inviteError ?? "", /无法连接到会合中继服务/);
    assert.equal(afterFail.federationLocalInfo?.isLocalOrPrivate, true);
    assert.equal(afterFail.federationLocalInfo?.federationHubUrl, "https://offline-hub.example.com");

    // 2. 1-click Clear Hub recovers immediately -> clears inviteError and generates local invite!
    const cleared = await useTeaHouse.getState().saveFederationHubUrl("");
    assert.equal(cleared.federationHubUrl, "");
    const afterRecover = useTeaHouse.getState();
    assert.equal(afterRecover.inviteError, null);
    assert.equal(afterRecover.federationLocalInfo?.federationHubUrl, "");
    assert.ok(afterRecover.activeInvite?.url.includes("t_recovered_local_invite1"));
  });
});
