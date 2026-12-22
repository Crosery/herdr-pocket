/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.6` Track 4 — `TICK-B6-5`):
 * Mobile Tea House Deep-Link Routing, `#k=` Fragment Preservation, Cold-Start Buffering &
 * Non-Assistant-Tab Disabled-to-Enabled 1-Click Flow:
 * 1. `app/tea/invite/[token].tsx` catches `herdrpocket://tea/invite/<token>#k=<key>` cleanly without
 *    Unmatched 404, reconstructs full URL preserving `#k=` even when Expo Router strips hash fragments,
 *    calls `useTeaHouse.getState().receiveIncomingInviteUrl(fullUrl)`, and calls
 *    `router.replace({ pathname: "/(tabs)", params: { segment: "teahouse" } })`.
 * 2. Cold start before `useAssistant.settingsHydrated`: buffers `pendingIncomingInviteUrl` with zero
 *    network/crypto side effects -> once `loadAssistantSettings()` / `applyAssistantState()` hydrates
 *    with `teaHouseEnabled: true`, automatically promotes to `queuedInviteLink` + `pendingOpenTeaHouseTab`
 *    and initializes Tea House.
 * 3. User on a non-Assistant tab (`/(tabs)/devices`) with `teaHouseEnabled === false` receives a deep link ->
 *    does NOT drop the link -> root `<MobileTeaInviteEnableGate />` renders「收到茶会邀请」with「开启并查看」->
 *    clicking「开启并查看」calls `setTeaHouseEnabled(true)` -> initializes Tea House -> previews the real
 *    signed invite into `pendingInvitePreview` -> redirects to `/(tabs)?segment=teahouse`!
 *
 * ZERO `.tsx`/`.css` `readFileSync`, ZERO dynamic `node:fs` evasion.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  getLastCapturedDialogProps,
  getMobileRouterReplaces,
  registerMobileTeaDeeplinkRenderHooks,
  renderMobileElementToStaticMarkup,
  resetMobileDeeplinkMocks,
  setMobileLinkingMock,
  setMobileRouteParamsMock,
} from "./_teaInviteDeeplinkRenderHelper.mjs";

registerMobileTeaDeeplinkRenderHooks();

const {
  createDemoTeaTransport,
  parseTeaInviteLink,
} = await import("@herdr-pocket/protocol");
const { useSettings } = await import("../src/lib/store.ts");
const {
  applyAssistantState,
  onAssistantFrame,
  resetAssistantThreadFences,
  setTeaHouseEnabled,
  useAssistant,
} = await import("../src/lib/assistant.ts");
const {
  recordLastObservedIncomingUrl,
  useTeaHouse,
} = await import("../src/lib/teaHouse.ts");
const {
  TEA_SCAN_TARGET_ROUTE,
  reconstructMobileTeaInviteUrl,
} = await import("../src/lib/teaHouseHelpers.ts");
const {
  default: TeaInviteDeepLinkScreen,
  dispatchTeaInviteDeepLinkRoute,
} = await import("../src/app/tea/invite/[token].tsx");
const { MobileTeaInviteEnableGate } = await import("../src/components/MobileTeaInviteEnableGate.tsx");

describe("P0 Track 4 (TICK-B6-5) Mobile: /tea/invite/[token] Route, #k= Preservation & Disabled 1-Click Enable Gate", () => {
  test("1. /tea/invite/[token] preserves #k= fragment when Expo Router strips hash and routes cleanly to /(tabs)?segment=teahouse", async () => {
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "mock://demo", deviceId: "mobile-route-test-1" });
    resetAssistantThreadFences("server-switch");

    const token = "t_mobile_route_12345678";
    const secret = "fragSecretKey_987654321";
    const fullDeepLink = `herdrpocket://tea/invite/${token}#k=${secret}`;

    // Verify pure reconstruction recovers `#k=` from cold initialURL, warm liveUrl, and last-observed cache,
    // while ignoring a stale initialURL belonging to a different token.
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        rawUrl: null,
        candidateUrls: [
          "herdrpocket://tea/invite/t_stale_other_99999999#k=wrongKey12345",
          fullDeepLink,
        ],
      }),
      `herdr://tea/invite/${token}#k=${secret}`,
    );
    assert.equal(
      reconstructMobileTeaInviteUrl({
        token,
        k: secret,
        rawUrl: null,
        candidateUrls: [],
      }),
      `herdr://tea/invite/${token}#k=${secret}`,
    );

    // Enable Tea House and simulate Expo Router navigating to /tea/invite/[token] (params only have token, no #k=)
    await setTeaHouseEnabled(true);
    setMobileRouteParamsMock({ token });
    setMobileLinkingMock({ initialUrl: fullDeepLink, liveUrl: null });

    const routeMarkup = renderMobileElementToStaticMarkup(TeaInviteDeepLinkScreen);
    assert.ok(routeMarkup.includes("data-pocket-spinner"), "Route screen should render loading shell while redirecting");

    const dispatched = await dispatchTeaInviteDeepLinkRoute({ token, liveUrl: null });
    assert.equal(dispatched.fullUrl, `herdr://tea/invite/${token}#k=${secret}`);
    assert.equal(dispatched.outcome, "queued");
    assert.equal(useTeaHouse.getState().queuedInviteLink, `herdr://tea/invite/${token}#k=${secret}`);
    assert.deepEqual(getMobileRouterReplaces(), [TEA_SCAN_TARGET_ROUTE]);

    // Warm start: a second invite arrives via live listener while initialUrl still holds the old token
    resetMobileDeeplinkMocks();
    const token2 = "t_mobile_warm_87654321";
    const secret2 = "warmSecretKey_11223344";
    const warmLink = `herdrpocket://tea/invite/${token2}#k=${secret2}`;
    recordLastObservedIncomingUrl(warmLink);
    setMobileLinkingMock({ initialUrl: fullDeepLink, liveUrl: null });

    const dispatchedWarm = await dispatchTeaInviteDeepLinkRoute({ token: token2, liveUrl: null });
    assert.equal(dispatchedWarm.fullUrl, `herdr://tea/invite/${token2}#k=${secret2}`);
    assert.equal(dispatchedWarm.outcome, "queued");
    assert.equal(useTeaHouse.getState().queuedInviteLink, `herdr://tea/invite/${token2}#k=${secret2}`);
    assert.deepEqual(getMobileRouterReplaces(), [TEA_SCAN_TARGET_ROUTE]);
  });

  test("2. Cold-start buffering before assistantSettingsHydrated replays deterministically on hydration (both enabled and disabled)", async () => {
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "https://relay-cold.example.com", deviceId: "mobile-cold-buf" });
    resetAssistantThreadFences("server-switch");

    const link = "herdrpocket://tea/invite/t_cold_buffer_123456#k=coldSecretKey1234";
    assert.equal(useAssistant.getState().settingsHydrated, false);
    assert.equal(useAssistant.getState().teaHouseEnabled, false);

    // Before hydration: buffered in pendingIncomingInviteUrl, NOT dropped, NOT prompting yet
    const outcome = useTeaHouse.getState().receiveIncomingInviteUrl(link);
    assert.equal(outcome, "buffered");
    assert.equal(useTeaHouse.getState().pendingIncomingInviteUrl, "herdr://tea/invite/t_cold_buffer_123456#k=coldSecretKey1234");
    assert.equal(useTeaHouse.getState().inviteEnablePromptUrl, null);
    assert.equal(useTeaHouse.getState().queuedInviteLink, null);

    // Hydrate with teaHouseEnabled: false -> automatically promotes to inviteEnablePromptUrl!
    applyAssistantState({
      items: [],
      busy: false,
      ready: true,
      voice: false,
      reminders: [],
      settings: { confirm: "never", teaHouseEnabled: false },
    });
    assert.equal(useAssistant.getState().settingsHydrated, true);
    assert.equal(useTeaHouse.getState().pendingIncomingInviteUrl, null);
    assert.equal(
      useTeaHouse.getState().inviteEnablePromptUrl,
      "herdr://tea/invite/t_cold_buffer_123456#k=coldSecretKey1234",
    );

    // Reset and test cold-start hydration with teaHouseEnabled: true -> promotes straight to queuedInviteLink + tab switch!
    useTeaHouse.getState().reset();
    resetAssistantThreadFences("server-switch");
    assert.equal(useTeaHouse.getState().receiveIncomingInviteUrl(link), "buffered");
    onAssistantFrame({
      type: "assistant_settings",
      settings: { confirm: "never", teaHouseEnabled: true },
    });
    assert.equal(useTeaHouse.getState().pendingIncomingInviteUrl, null);
    assert.equal(useTeaHouse.getState().inviteEnablePromptUrl, null);
    assert.equal(
      useTeaHouse.getState().queuedInviteLink,
      "herdr://tea/invite/t_cold_buffer_123456#k=coldSecretKey1234",
    );
    assert.equal(useTeaHouse.getState().pendingOpenTeaHouseTab, true);
  });

  test("3. Non-Assistant tab + teaHouseEnabled === false -> root <MobileTeaInviteEnableGate /> 1-click enables, inits, previews invite & routes to Tea House", async () => {
    const origFetch = globalThis.fetch;
    resetMobileDeeplinkMocks();
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "https://relay-enable-gate.example.com", deviceId: "mobile-gate-dev" });
    resetAssistantThreadFences("server-switch");

    // Prepare a real signed Tea House invite using in-memory demo transport backing our mock Relay fetch
    const demoBackend = createDemoTeaTransport("mobile-gate-dev");
    const incomingDemo = await demoBackend.createIncomingDemoInvite();
    const parsedIncoming = parseTeaInviteLink(incomingDemo.url);
    assert.ok(parsedIncoming?.token && parsedIncoming?.handshakeKey);
    const mobileSchemeInvite = `herdrpocket://tea/invite/${parsedIncoming.token}#k=${parsedIncoming.handshakeKey}`;

    // Also build a standalone peer engine to verify invite metadata cleanly
    let remoteTeaEnabled = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      if (url.endsWith("/v1/assistant/settings") && method === "POST") {
        if (typeof parsedBody?.teaHouseEnabled === "boolean") {
          remoteTeaEnabled = parsedBody.teaHouseEnabled;
        }
        return new Response(
          JSON.stringify({ confirm: "never", teaHouseEnabled: remoteTeaEnabled }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const pathStart = url.indexOf("/v1/tea/");
      if (pathStart >= 0) {
        const teaPath = url.slice(pathStart);
        const result = await demoBackend.transport.request(teaPath, {
          method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      // Hydrate settings with teaHouseEnabled: false (simulating user on Devices/Settings tab with Tea House OFF)
      applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        reminders: [],
        settings: { confirm: "never", teaHouseEnabled: false },
      });
      assert.equal(useAssistant.getState().teaHouseEnabled, false);

      // Gate is invisible before invite arrives
      const hiddenHtml = renderMobileElementToStaticMarkup(MobileTeaInviteEnableGate);
      assert.equal(hiddenHtml, "", "Enable gate must render nothing when no invite is pending");

      // Deep link arrives while user is NOT on Assistant tab and teaHouseEnabled === false
      const outcome = useTeaHouse.getState().receiveIncomingInviteUrl(mobileSchemeInvite);
      assert.equal(outcome, "prompt_enable");
      assert.equal(
        useTeaHouse.getState().inviteEnablePromptUrl,
        `herdr://tea/invite/${parsedIncoming.token}#k=${parsedIncoming.handshakeKey}`,
      );

      // Root <MobileTeaInviteEnableGate /> renders the enable prompt dialog
      const visibleHtml = renderMobileElementToStaticMarkup(MobileTeaInviteEnableGate);
      assert.ok(visibleHtml.includes("收到茶会邀请"), `Expected dialog title, got: ${visibleHtml}`);
      assert.ok(visibleHtml.includes("开启并查看"), `Expected 1-click CTA button, got: ${visibleHtml}`);
      assert.ok(visibleHtml.includes("暂不开启"), `Expected dismiss CTA button, got: ${visibleHtml}`);

      const dialogProps = getLastCapturedDialogProps();
      assert.ok(dialogProps?.visible, "PocketDialog must be visible");
      const enableAction = dialogProps.actions.find((a) => a.label === "开启并查看");
      assert.ok(enableAction, "Must expose 开启并查看 action");

      // Click「开启并查看」-> calls setTeaHouseEnabled(true) -> ensureInitialized -> previewInvite -> router.replace(teahouse)!
      await enableAction.onPress();
      // Wait one microtask flush for the async callback invoked via `void handleEnableAndPreview()`
      for (let i = 0; i < 40 && !useTeaHouse.getState().pendingInvitePreview; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(remoteTeaEnabled, true, "Relay teaHouseEnabled must be persisted as true");
      assert.equal(useAssistant.getState().teaHouseEnabled, true);
      assert.equal(useTeaHouse.getState().ready, true, "Tea House engine must be initialized");
      assert.equal(useTeaHouse.getState().inviteEnablePromptUrl, null, "Enable prompt must close after handoff");
      assert.equal(
        useTeaHouse.getState().pendingInvitePreview?.preview.creator.displayName,
        "星野 · 团子",
        "Invite must be previewed automatically into pendingInvitePreview",
      );
      assert.deepEqual(
        getMobileRouterReplaces(),
        [TEA_SCAN_TARGET_ROUTE],
        "Must navigate to /(tabs)?segment=teahouse so the friend confirmation dialog appears immediately",
      );

      // Clean up
      useTeaHouse.getState().reset();
    } finally {
      globalThis.fetch = origFetch;
      useAssistant.setState({ teaHouseEnabled: false, settingsHydrated: false });
      useTeaHouse.getState().reset();
    }
  });
});
