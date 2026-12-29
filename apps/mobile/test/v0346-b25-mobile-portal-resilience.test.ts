/**
 * Permanent Deterministic Regression Suite (`v0.3.46-beta.25` T-068c & Mobile T-068a):
 * 1. Fast first-frame hydration (`resolveMobileInitialCaptureConfig` &
 *    `startMobilePortalFastHydration`): parallel compact first-frame capture + stream subscribe,
 *    single bounded retry if no frame rendered within `MOBILE_PORTAL_FIRST_FRAME_RETRY_MS`,
 *    and clean timer/subscription teardown.
 * 2. Seamless transport switch detection (`detectMobilePortalTransportSwitch`) and live
 *    transport + FPS badge formatting (`formatMobileTransportFpsBadge`, zero emojis).
 * 3. Trackpad touch ergonomics (`resolveMobilePointerActionTarget`): clicks, right-clicks, and
 *    long-press drags in `trackpad` mode act at the trackpad cursor (never teleporting to tap
 *    coordinates), while `touch` mode uses exact inverse-transformed finger targets.
 * 4. Mobile healthy local/LAN WS long-RPC eviction guard (`shouldDeferMobileWsLongRpcEviction` +
 *    `MOBILE_WEBRTC_LONG_SERVER_METHODS` including `browser.status`).
 * 5. Real Light & Dark React render of `<MobilePortalControlsBar />` verifying 1-tap
 *    「强制刷新画面」recovery button alongside existing zoom/sharpness/route controls.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";
import {
  MOBILE_PORTAL_FAST_FIRST_FRAME_MAX_WIDTH,
  MOBILE_PORTAL_FAST_FIRST_FRAME_QUALITY,
  MOBILE_PORTAL_FIRST_FRAME_RETRY_MS,
  MOBILE_STAGE_DECODE_WATCHDOG_MS,
  detectMobilePortalTransportSwitch,
  formatMobileTransportFpsBadge,
  resolveMobileInitialCaptureConfig,
  resolveMobilePointerActionTarget,
  shouldDeferMobileWsLongRpcEviction,
  startMobilePortalFastHydration,
} from "../src/lib/mobilePortalFastStart.ts";

const HOST_KEY = "__HP_MOBILE_B25_PORTAL_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-mobile-b25-portal",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const ScrollView = makeHost("ScrollView");
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-system-ui": `throw new Error("MobilePortalControlsBar must NEVER import expo-system-ui");`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { MobilePortalControlsBar } = await import("../src/components/MobilePortalControlsBar.tsx");
const { MOBILE_WEBRTC_LONG_SERVER_METHODS } = await import("../src/lib/direct.ts");

describe("v0.3.46-beta.25 T-068c: Mobile Remote Desktop Fast-Start, Resilience & Ergonomics", () => {
  test("1. Fast first-frame hydration fires compact initial capture in parallel with stream subscribe and retries once if still blank", (t) => {
    const clock = (
      t as unknown as {
        mock: { timers: { enable: (opts: { apis: string[] }) => void; tick: (ms: number) => void; reset: () => void } };
      }
    ).mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      // Cold start caps initial one-shot frame dimensions for rapid cellular/WAN paint
      assert.deepEqual(
        resolveMobileInitialCaptureConfig({ hasFrame: false, presetMaxWidth: 1920, presetQuality: 86 }),
        { maxWidth: MOBILE_PORTAL_FAST_FIRST_FRAME_MAX_WIDTH, quality: MOBILE_PORTAL_FAST_FIRST_FRAME_QUALITY },
      );
      // Warm state preserves full user preset
      assert.deepEqual(
        resolveMobileInitialCaptureConfig({ hasFrame: true, presetMaxWidth: 1920, presetQuality: 86 }),
        { maxWidth: 1920, quality: 86 },
      );

      // Parallel capture(true) + subscribe, followed by ONE bounded retry at MOBILE_PORTAL_FIRST_FRAME_RETRY_MS when still !hasFrame()
      const events: string[] = [];
      let rendered = false;
      let unsubbed = 0;
      const stop = startMobilePortalFastHydration({
        hasFrame: () => rendered,
        capture: (fast) => events.push(`cap:${fast ? "fast" : "full"}`),
        subscribeStream: () => {
          events.push("sub");
          return () => { unsubbed += 1; };
        },
      });
      assert.deepEqual(events, ["cap:fast", "sub"]);
      clock.tick(MOBILE_PORTAL_FIRST_FRAME_RETRY_MS - 1);
      assert.deepEqual(events, ["cap:fast", "sub"]);
      clock.tick(1);
      assert.deepEqual(events, ["cap:fast", "sub", "cap:full"]);
      stop();
      assert.equal(unsubbed, 1);

      // When first frame renders before retry deadline, no redundant retry capture fires
      const fastEvents: string[] = [];
      let fastRendered = false;
      const stopFast = startMobilePortalFastHydration({
        hasFrame: () => fastRendered,
        capture: (fast) => fastEvents.push(`cap:${fast ? "fast" : "full"}`),
        subscribeStream: () => {
          fastEvents.push("sub");
          return () => {};
        },
      });
      fastRendered = true;
      clock.tick(MOBILE_PORTAL_FIRST_FRAME_RETRY_MS + 500);
      assert.deepEqual(fastEvents, ["cap:fast", "sub"]);
      stopFast();
      assert.ok(MOBILE_STAGE_DECODE_WATCHDOG_MS >= 1_500);
    } finally {
      clock.reset();
    }
  });

  test("2. Transport switch detection, live transport + FPS badge formatting, and trackpad cursor non-teleport target math", () => {
    assert.equal(detectMobilePortalTransportSwitch(null, "relay:0"), false);
    assert.equal(detectMobilePortalTransportSwitch("relay:0", "relay:0"), false);
    assert.equal(detectMobilePortalTransportSwitch("relay:0", "webrtc-p2p:1"), true);
    assert.equal(detectMobilePortalTransportSwitch("webrtc-p2p:1", "relay:0"), true);

    assert.equal(formatMobileTransportFpsBadge("直连 12ms", 29.6, true), "直连 12ms · 30fps");
    assert.equal(formatMobileTransportFpsBadge("中继 28ms", 0, true), "中继 28ms");
    assert.equal(formatMobileTransportFpsBadge("中继 28ms", 24, false), "中继 28ms");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(formatMobileTransportFpsBadge("直连 12ms", 30, true)), false);

    // Trackpad mode clicks/long-presses target the trackpad cursor (never teleport to finger coordinates!)
    assert.deepEqual(
      resolveMobilePointerActionTarget({
        controlMode: "trackpad",
        cursor: { nx: 0.82, ny: 0.19 },
        touchTarget: { nx: 0.35, ny: 0.74, inside: true },
      }),
      { nx: 0.82, ny: 0.19, inside: true },
    );
    // Touch mode acts directly at mapped finger location
    assert.deepEqual(
      resolveMobilePointerActionTarget({
        controlMode: "touch",
        cursor: { nx: 0.82, ny: 0.19 },
        touchTarget: { nx: 0.35, ny: 0.74, inside: true },
      }),
      { nx: 0.35, ny: 0.74, inside: true },
    );
  });

  test("3. Mobile healthy local/LAN WS direct link defers slow backend RPC eviction (including browser.status) while keeping WebRTC & dead-link eviction strict", () => {
    for (const m of ["browser.status", "browser.act", "browser.run", "browser.net"] as const) {
      assert.equal(MOBILE_WEBRTC_LONG_SERVER_METHODS.has(m), true, `MOBILE_WEBRTC_LONG_SERVER_METHODS must include ${m}`);
    }

    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "lan-p2p",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
      }),
      true,
    );
    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "local",
        method: "session.events",
        wsOpen: true,
        missedPongs: 1,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
      }),
      true,
    );
    // WebRTC, stale bidirectional, missed pongs, closed socket, or interactive input MUST NOT defer!
    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "webrtc-p2p",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
      }),
      false,
    );
    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "lan-p2p",
        method: "terminal.input",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: false,
      }),
      false,
    );
    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "lan-p2p",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 2,
        missedPongLimit: 2,
        staleBidirectional: false,
        isLongServerMethod: true,
      }),
      false,
    );
    assert.equal(
      shouldDeferMobileWsLongRpcEviction({
        kind: "lan-p2p",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 0,
        missedPongLimit: 2,
        staleBidirectional: true,
        isLongServerMethod: true,
      }),
      false,
    );
  });

  test("4. MobilePortalControlsBar exposes 1-tap 「强制刷新画面」 recovery button across Light & Dark themes", () => {
    for (const dark of [false, true]) {
      let refreshes = 0;
      const tree = host.render(MobilePortalControlsBar, {
        palette: makePalette(dark),
        insideFullscreen: false,
        readOnlySpace: false,
        cuInteractive: true,
        keyboardOpen: false,
        textInput: "",
        onChangeText: () => {},
        onSendText: () => {},
        onSendQuickKey: () => {},
        zoomMode: "fit" as const,
        onSelectZoomMode: () => {},
        hideRemoteCursor: false,
        onToggleHideRemoteCursor: () => {},
        sharpHoldActive: false,
        onToggleSharpHold: () => {},
        routePreference: "auto" as const,
        onSelectRoutePreference: () => {},
        onForceRefreshFrame: () => { refreshes += 1; },
      });
      const text = collectText(tree);
      assert.ok(text.includes("强制刷新画面"), `expected 强制刷新画面 pill in ${dark ? "dark" : "light"} theme`);
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text), false, "zero emojis allowed");
      const btn = findNodes(tree, (n) => n.props?.accessibilityLabel === "强制刷新画面" && typeof n.props?.onPress === "function")[0];
      assert.ok(btn && typeof btn.props?.onPress === "function");
      (btn.props.onPress as () => void)();
      assert.equal(refreshes, 1);
    }
  });
});
