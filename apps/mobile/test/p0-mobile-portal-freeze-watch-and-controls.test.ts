/**
 * Permanent P0 Mobile Regression & Real React Render Suite (Track 7 - Mobile):
 * 1. `MobilePortalFreezeWatch`: counts ONLY genuinely rendered frames (`onLoad`), distinguishes
 *    all 3 freeze causes (`not_drawn`, `video_lost`, `quiet`), auto-increments `surfaceEpoch` at 6s,
 *    and rate-limits `viewer_log` to `<= 20/min`.
 * 2. `MobilePortalInputWatch`: detects 1.8s silent input blackhole and activates bypass fallback.
 * 3. `MobileRouteMemory`: 7-day TTL, 1.3x hysteresis, hotspot (`bridge100`/`ap1`/subnet) &
 *    VPN-over-WiFi topology detection, `10s/20s/30s` fast re-probe, pure-Chinese `RoutePreference`.
 * 4. Real interactive React render of `<MobilePortalControlsBar />` (ZERO `expo-system-ui` import!)
 *    verifying `适应 / 填充 / 1:1` zoom buttons, local Chinese text input bar with「发送」&「发送并回车」,
 *    「隐藏远端光标」toggle, 「文字锐利优先」toggle, pure-Chinese route labels, and freeze banner rebuild.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  DirectEndpoint,
  DirectRoutePreference,
  PortalMobileZoomMode,
  PortalViewerLogEntry,
} from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_T7_PORTAL_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-mobile-t7-portal",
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
    // Explicitly throw if MobilePortalControlsBar ever pulls expo-system-ui!
    "expo-system-ui": `throw new Error("MobilePortalControlsBar must NEVER import expo-system-ui");`,
  },
});

const {
  DIRECT_FAST_REPROBE_DELAYS_MS,
  DIRECT_ROUTE_MEMORY_TTL_MS,
  DIRECT_ROUTE_PREFERENCE_LABELS,
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_NOT_DRAWN_MS,
  PORTAL_FREEZE_QUIET_MS,
  PORTAL_FREEZE_VIDEO_LOST_MS,
  PORTAL_INPUT_BLACKHOLE_MS,
  PORTAL_VIEWER_LOG_MAX_PER_MIN,
} = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const {
  MobilePortalFreezeWatch,
  MobilePortalInputWatch,
  MobileViewerLogRateLimiter,
} = await import("../src/lib/portalFreezeWatch.ts");
const {
  MobileRouteMemory,
  computeMobileZoomScale,
  detectMobileNetworkTopology,
  enforceMobileRoutePreferenceOnActiveLink,
  evictMobileDirectLinkForBypass,
  filterMobileEndpointsByPreference,
  mobileRouteKey,
  nextMobileFastReprobeDelayMs,
  registerActiveMobileDirectLink,
  shouldSwitchMobileRoute,
  unregisterActiveMobileDirectLink,
} = await import("../src/lib/routeMemory.ts");
const { MobilePortalControlsBar } = await import("../src/components/MobilePortalControlsBar.tsx");

describe("P0 Track 7: Mobile PortalFreezeWatch, RouteMemory & MobilePortalControlsBar", () => {
  test("1. MobilePortalFreezeWatch counts only rendered frames, catches 3 freeze causes, auto-rebuilds at 6s, and caps logs at 20/min", () => {
    const rebuilds: number[] = [];
    const logs: PortalViewerLogEntry[] = [];
    const fw = new MobilePortalFreezeWatch({
      portalId: "ptl-mob-1",
      nowMs: 20_000,
      callbacks: {
        onRebuildSurface: (epoch) => rebuilds.push(epoch),
        onViewerLog: (entry) => logs.push(entry),
      },
    });

    fw.recordPacketReceived(20_500);
    assert.equal(fw.totalRenderedFrames, 0);
    assert.equal(fw.evaluate(20_000 + PORTAL_FREEZE_NOT_DRAWN_MS).cause, "not_drawn");

    const rebuild = fw.evaluate(20_000 + PORTAL_FREEZE_AUTO_RECOVER_MS);
    assert.equal(rebuild.rebuilt, true);
    assert.equal(rebuild.surfaceEpoch, 1);
    assert.deepEqual(rebuilds, [1]);

    fw.recordRenderedFrame(26_500);
    assert.equal(fw.totalRenderedFrames, 1);
    assert.equal(fw.banner, null);

    // video_lost at 3.5s
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-1", encoderFrames: 3, inputSeq: 0, mode: "sharp_hold", at: 27_000 }, 27_000);
    assert.equal(fw.evaluate(27_000 + PORTAL_FREEZE_VIDEO_LOST_MS).cause, "video_lost");

    // quiet at 3.5s
    const fwQuiet = new MobilePortalFreezeWatch({ portalId: "ptl-mob-q", nowMs: 40_000 });
    fwQuiet.recordRenderedFrame(40_100);
    fwQuiet.recordUserInput(40_200);
    assert.equal(fwQuiet.evaluate(40_100 + PORTAL_FREEZE_QUIET_MS).cause, "quiet");

    // InputWatch 1.8s blackhole bypass & 20/min limiter
    const bypasses: string[] = [];
    const iw = new MobilePortalInputWatch({
      portalId: "ptl-mob-1",
      onBypassFallback: (r) => bypasses.push(r),
      onViewerLog: (e) => logs.push(e),
    });
    iw.recordInputDispatched(1_000);
    assert.equal(iw.evaluate(1_000 + PORTAL_INPUT_BLACKHOLE_MS - 1).blackhole, false);
    assert.equal(iw.evaluate(1_000 + PORTAL_INPUT_BLACKHOLE_MS).bypassActive, true);
    assert.equal(bypasses.length, 1);
    iw.recordInputConfirmed(1);
    assert.equal(iw.isBypassActive, false);

    const rl = new MobileViewerLogRateLimiter();
    let passed = 0;
    for (let i = 0; i < 30; i += 1) if (rl.allow(50_000 + i * 50)) passed += 1;
    assert.equal(passed, PORTAL_VIEWER_LOG_MAX_PER_MIN);
    assert.ok(logs.length >= 2);

    // Idle static desktop survival: 15s with 1Hz heartbeat/pulse MUST trigger ZERO freeze banners & ZERO rebuilds!
    let idleRebuilds = 0;
    const fwIdle = new MobilePortalFreezeWatch({
      portalId: "ptl-mob-idle",
      nowMs: 100_000,
      callbacks: { onRebuildSurface: () => { idleRebuilds += 1; } },
    });
    fwIdle.recordRenderedFrame(100_050);
    for (let sec = 1; sec <= 15; sec += 1) {
      const now = 100_050 + sec * 1_000;
      fwIdle.recordHeartbeat(now);
      fwIdle.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-idle", encoderFrames: 1, inputSeq: 0, mode: "sharp_hold", at: now }, now);
      const res = fwIdle.evaluate(now);
      assert.equal(res.cause, null, `15s static idle heartbeat at ${sec}s must never false-freeze`);
      assert.equal(res.rebuilt, false);
    }
    assert.equal(idleRebuilds, 0);

    // Coalesced-frame idle survival (Product P0-1B): encoderFrames=10 vs renderedFrames=9 then 15s static -> 0 false video_lost & 0 rebuilds!
    let coalescedRebuilds = 0;
    const fwCoalesced = new MobilePortalFreezeWatch({
      portalId: "ptl-mob-coalesced",
      nowMs: 200_000,
      callbacks: { onRebuildSurface: () => { coalescedRebuilds += 1; } },
    });
    for (let i = 0; i < 9; i += 1) fwCoalesced.recordRenderedFrame(200_000 + i * 20);
    fwCoalesced.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-coalesced", encoderFrames: 10, inputSeq: 0, mode: "sharp_hold", at: 200_500 }, 200_500);
    for (let sec = 1; sec <= 15; sec += 1) {
      const now = 200_500 + sec * 1_000;
      fwCoalesced.recordHeartbeat(now);
      fwCoalesced.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-coalesced", encoderFrames: 10, inputSeq: 0, mode: "sharp_hold", at: now }, now);
      const res = fwCoalesced.evaluate(now);
      assert.equal(res.cause, null, `mobile coalesced-frame static idle at ${sec}s must never false-trigger video_lost`);
      assert.equal(res.rebuilt, false);
    }
    assert.equal(coalescedRebuilds, 0);
  });

  test("2. MobileRouteMemory persists 7-day storage, enforces 1.3x hysteresis in rankEndpoints, active-link preference enforcement & real zoom scale math", async () => {
    const hotspot = detectMobileNetworkTopology({ interfaceNames: ["bridge100", "ap1"] });
    assert.equal(hotspot.isPersonalHotspot, true);
    const vpnWifi = detectMobileNetworkTopology({ interfaceNames: ["en0", "utun3"], wifiConnected: true, localAddrs: ["100.64.5.9"] });
    assert.equal(vpnWifi.isVpnOverWifi, true);

    assert.equal(shouldSwitchMobileRoute(100, 85), false);
    assert.equal(shouldSwitchMobileRoute(100, 70), true);
    assert.deepEqual(
      [nextMobileFastReprobeDelayMs(0), nextMobileFastReprobeDelayMs(1), nextMobileFastReprobeDelayMs(2)],
      [...DIRECT_FAST_REPROBE_DELAYS_MS],
    );

    const backing = new Map<string, string>();
    const asyncStorage = {
      getItem: async (k: string) => backing.get(k) ?? null,
      setItem: async (k: string, v: string) => { backing.set(k, v); },
    };
    let clock = 500_000;
    const mem = new MobileRouteMemory({ storage: asyncStorage, now: () => clock });
    const eps: DirectEndpoint[] = [
      { host: "198.51.100.12", port: 7421, kind: "lan" },
      { host: "100.64.88.2", port: 7421, kind: "vpn" },
      { host: "240e:3b7:200::8", port: 7421, kind: "public" },
    ];
    assert.deepEqual(filterMobileEndpointsByPreference(eps, "relay_only"), []);
    assert.deepEqual(filterMobileEndpointsByPreference(eps, "no_tailnet").map((e) => e.kind), ["lan", "public"]);
    assert.equal(filterMobileEndpointsByPreference(eps, "tailnet_only")[0]!.kind, "vpn");

    mem.recordSuccess("h1", "cell-5g", mobileRouteKey(eps[2]!), 22, clock);
    mem.recordFailure("h1", "cell-5g", mobileRouteKey(eps[1]!), clock);
    mem.setRoutePreference("no_tailnet");

    // Re-hydrate in a fresh instance -> must restore 7-day routes & preference!
    const restored = new MobileRouteMemory({ storage: null, now: () => clock });
    await restored.attachStorage(asyncStorage);
    assert.equal(restored.getRoutePreference(), "no_tailnet");
    const ranked = restored.rankEndpoints("h1", "cell-5g", eps, { preference: "auto", nowMs: clock });
    assert.equal(ranked[0]!.host, "240e:3b7:200::8");
    assert.equal(ranked[2]!.host, "100.64.88.2");

    // 1.3x hysteresis directly inside rankEndpoints: incumbent 100ms stays ahead of 85ms candidate!
    restored.recordSuccess("h2", "wifi-a", mobileRouteKey(eps[0]!), 85, clock);
    restored.recordSuccess("h2", "wifi-a", mobileRouteKey(eps[2]!), 100, clock + 50);
    const hystRanked = restored.rankEndpoints("h2", "wifi-a", [eps[0]!, eps[2]!], { preference: "auto", nowMs: clock + 60 });
    assert.equal(hystRanked[0]!.host, eps[2]!.host, "1.3x hysteresis must prevent flapping from 100ms incumbent to 85ms");

    // Active link immediate enforcement + blackhole eviction
    let closedVpn = 0;
    let evictedLan = 0;
    const fakeVpn = { open: true, kind: "vpn-p2p", close: () => { closedVpn += 1; }, evictForStall: () => {} };
    const fakeLan = { open: true, kind: "lan-p2p", close: () => {}, evictForStall: () => { evictedLan += 1; } };
    registerActiveMobileDirectLink("h-act", fakeVpn);
    registerActiveMobileDirectLink("h-act", fakeLan);
    assert.equal(enforceMobileRoutePreferenceOnActiveLink("h-act", "no_tailnet"), 1);
    assert.equal(closedVpn, 1);
    assert.equal(evictMobileDirectLinkForBypass("h-act"), 2);
    assert.equal(evictedLan, 1);
    unregisterActiveMobileDirectLink("h-act", fakeVpn);
    unregisterActiveMobileDirectLink("h-act", fakeLan);

    // Real frame/box zoom scale math (fit / fill / 1:1)
    assert.equal(computeMobileZoomScale("fit", { width: 1920, height: 1080 }, { width: 400, height: 800 }), 1);
    assert.ok(computeMobileZoomScale("fill", { width: 1920, height: 1080 }, { width: 400, height: 800 }) > 1.5);
    assert.ok(computeMobileZoomScale("native", { width: 1920, height: 1080 }, { width: 400, height: 800 }) >= 2);

    clock += DIRECT_ROUTE_MEMORY_TTL_MS + 1;
    assert.equal(restored.getEntry("h1", "cell-5g", mobileRouteKey(eps[2]!), clock), null);
  });

  test("3. MobilePortalControlsBar renders Light+Dark without expo-system-ui, supports 适应/填充/1:1, 发送并回车, hide-remote-cursor, sharp_hold & pure-Chinese route labels", () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      const sentTexts: Array<{ text: string; enter: boolean }> = [];
      let zoomMode: PortalMobileZoomMode = "fit";
      let hideRemoteCursor = false;
      let sharpHold = false;
      let routePref: DirectRoutePreference = "auto";
      let rebuilt = 0;

      const tree = host.render(MobilePortalControlsBar, {
        palette,
        insideFullscreen: false,
        readOnlySpace: false,
        cuInteractive: true,
        keyboardOpen: true,
        textInput: "你好世界",
        onChangeText: () => {},
        onSendText: (appendEnter: boolean) => { sentTexts.push({ text: "你好世界", enter: appendEnter }); },
        onSendQuickKey: () => {},
        zoomMode,
        onSelectZoomMode: (m: PortalMobileZoomMode) => { zoomMode = m; },
        hideRemoteCursor,
        onToggleHideRemoteCursor: () => { hideRemoteCursor = !hideRemoteCursor; },
        sharpHoldActive: sharpHold,
        onToggleSharpHold: () => { sharpHold = !sharpHold; },
        routePreference: routePref,
        onSelectRoutePreference: (p: DirectRoutePreference) => { routePref = p; },
        freezeBanner: {
          cause: "not_drawn" as const,
          title: "画面渲染卡顿",
          detail: "已收到新画面但画布未刷新，正在自动重建渲染层",
          stalledMs: 2_400,
          surfaceEpoch: 1,
        },
        onManualRebuild: () => { rebuilt += 1; },
      });

      const allText = collectText(tree);
      assert.doesNotMatch(allText, /P2P/i, "MobilePortalControlsBar must never render P2P wording");
      for (const expected of [
        "适应", "填充", "1:1", "文字锐利优先", "隐藏远端光标", "发送", "发送并回车", "重连画面",
        DIRECT_ROUTE_PREFERENCE_LABELS.auto,
        DIRECT_ROUTE_PREFERENCE_LABELS.relay_only,
        DIRECT_ROUTE_PREFERENCE_LABELS.tailnet_only,
        DIRECT_ROUTE_PREFERENCE_LABELS.no_tailnet,
      ]) {
        assert.ok(allText.includes(expected), `expected "${expected}" in rendered controls (${dark ? "dark" : "light"})`);
      }

      const tapByLabel = (label: string) => {
        const hit = findNodes(tree, (n) => n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
        assert.ok(hit && typeof hit.props?.onPress === "function", `missing pressable "${label}"`);
        (hit.props.onPress as () => void)();
      };

      tapByLabel("缩放模式 1:1");
      assert.equal(zoomMode, "native");
      tapByLabel("缩放模式 填充");
      assert.equal(zoomMode, "fill");
      tapByLabel("发送并回车");
      assert.deepEqual(sentTexts, [{ text: "你好世界", enter: true }]);
      tapByLabel("隐藏远端光标");
      assert.equal(hideRemoteCursor, true);
      tapByLabel("文字锐利优先");
      assert.equal(sharpHold, true);
      tapByLabel("链路策略 跳过虚拟组网");
      assert.equal(routePref, "no_tailnet");
      tapByLabel("立即重建画面");
      assert.equal(rebuilt, 1);
    }

    // Read-only mode hides interactive-only 隐藏远端光标 while keeping zoom / 文字锐利优先 / route controls
    const roTree = host.render(MobilePortalControlsBar, {
      palette: makePalette(false),
      insideFullscreen: false,
      readOnlySpace: true,
      cuInteractive: false,
      keyboardOpen: false,
      textInput: "",
      onChangeText: () => {},
      onSendText: () => {},
      onSendQuickKey: () => {},
      zoomMode: "fit" as PortalMobileZoomMode,
      onSelectZoomMode: () => {},
      hideRemoteCursor: false,
      onToggleHideRemoteCursor: () => {},
      sharpHoldActive: false,
      onToggleSharpHold: () => {},
      routePreference: "auto" as DirectRoutePreference,
      onSelectRoutePreference: () => {},
      freezeBanner: null,
      onManualRebuild: () => {},
    });
    const roText = collectText(roTree);
    assert.equal(roText.includes("隐藏远端光标"), false, "readOnlySpace must hide interactive-only hideRemoteCursor toggle");
    assert.ok(roText.includes("文字锐利优先"));
    assert.ok(roText.includes("适应"));
  });
});
