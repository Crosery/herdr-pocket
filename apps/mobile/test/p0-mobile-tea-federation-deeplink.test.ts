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
  parseTeaInviteLink,
  parseTeaInviteLinkWithRelay,
} = await import("@herdr-pocket/protocol");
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
});
