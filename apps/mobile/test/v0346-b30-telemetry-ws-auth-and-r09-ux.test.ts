/**
 * Permanent deterministic regression suite for M-04, M-02, and R-09 (#129, #116, APK size):
 * 1. M-04: `sys.mobile_boot` real `appVersion` + fine-grained `platform` (`ios`/`android`/`harmony`),
 *    `perf.rpc`, `link.webrtc` (zero `n/ams`), deduplicated `app.boundary` / unhandled rejections,
 *    and `applog` redaction of `%2FUsers%2F`, `hst_*`, `herdr-ticket.*`, `herdr-auth.*`.
 * 2. M-02: Token-free Relay WS/Notify auth (`Authorization: Bearer` header on native iOS/Android,
 *    `POST /v1/auth/stream-ticket` + `Sec-WebSocket-Protocol` on Web/HarmonyOS, `404` legacy
 *    Relay fallback, `401` unauthorized handling, and zero `?token=` leaks in native Swift/Kotlin).
 * 3. R-09 `#129`: Search-cancel scroll restore, strict out-of-viewport `需要你` banner gating,
 *    and Android virtualized-list `selectable` gating across `md.tsx`, `chat.tsx`, etc.
 * 4. R-09 `#116` P1: Mobile terminal quick paste anti-misclick / multi-line guard + responsive
 *    terminal viewport solver + Android APK size packaging flags in `withAndroidBuild.js`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { installMobileTsxHooks, nodeFs } from "./_tsxRenderHelper.mjs";

let mockPlatformOs = "android";
(globalThis as Record<string, unknown>).__HP_B30_GET_OS__ = () => mockPlatformOs;

installMobileTsxHooks({
  namespace: "hp-b30-telemetry-ws-ux",
  stubs: {
    "react-native": `
      export const Platform = {
        get OS() { return globalThis.__HP_B30_GET_OS__(); },
        Version: "15",
      };
      export const AppState = {
        currentState: "active",
        addEventListener: () => ({ remove() {} }),
      };
      export const Dimensions = { get: () => ({ width: 412, height: 915 }) };
      export const PixelRatio = { get: () => 2.75 };
    `,
    "expo-constants": `
      export default {
        expoConfig: { version: "0.3.46-beta.30", ios: { buildNumber: "304630" }, android: { versionCode: 304630 } },
        nativeBuildVersion: "304630",
      };
    `,
    "@react-native-async-storage/async-storage": `
      export default { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  },
});

const { getAppLogRingForTest, resetAppLogForTest, applog } = await import("../src/lib/applog.ts");
const {
  formatTelemetryMs,
  registerMobileExpoConstants,
  resetMobileTelemetryMetaForTest,
  resolveMobileAppVersion,
  resolveMobilePlatform,
} = await import("../src/lib/mobileTelemetryMeta.ts");
const {
  flushMobileRpcPerfSummary,
  recordMobileRpcPerf,
  recordMobileWebRtcEvent,
  reportMobileErrorBoundary,
  resetMobileRuntimeTelemetryForTest,
} = await import("../src/lib/mobileRuntimeTelemetry.ts");
const { startMobilePerfTelemetry } = await import("../src/lib/perfTelemetry.ts");
const {
  RELAY_STREAM_TICKET_PATH,
  RELAY_WS_SUBPROTOCOL_V1,
  buildCleanRelayWsUrl,
  openAuthenticatedRelayWebSocket,
  supportsCustomWsHeaders,
} = await import("../src/lib/mobileWsAuth.ts");
const {
  cancelSearchScrollRestore,
  createSearchScrollRestoreState,
  onSearchListContentSizeChange,
  onSearchListScroll,
  onSearchModeTransition,
  resolveStrictOutOfViewportNeedsYouVisible,
} = await import("../src/lib/mobileSearchScrollRestore.ts");
const { resolvePlatformTextSelectable } = await import("../src/lib/mobileRenderStability.ts");
const {
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  TerminalPasteTapGuard,
  classifyTerminalPasteText,
  computeMobileTerminalViewport,
  computeTerminalCursorScrollX,
} = await import("../src/lib/mobileTerminalUx.ts");

function readSrc(rel: string): string {
  return nodeFs.readFileSync(new URL(rel, import.meta.url), "utf8");
}

describe("M-04: Mobile Boot Version/Platform, perf.rpc, link.webrtc & ErrorBoundary Telemetry", () => {
  test("1. sys.mobile_boot & platform resolver emit real appVersion and ios/android/harmony (never generic 'mobile')", () => {
    resetAppLogForTest();
    resetMobileTelemetryMetaForTest();
    const appJson = JSON.parse(readSrc("../app.json")) as {
      expo: { version: string; ios?: { buildNumber?: string }; android?: { versionCode?: number } };
    };
    registerMobileExpoConstants({
      expoConfig: appJson.expo,
      nativeBuildVersion: String(appJson.expo.android?.versionCode ?? "304629"),
    });
    mockPlatformOs = "android";
    assert.equal(resolveMobilePlatform({ platformOs: "ios" }), "ios");
    assert.equal(resolveMobilePlatform({ platformOs: "android" }), "android");
    assert.equal(resolveMobilePlatform({ platformOs: "harmony" }), "harmony");
    assert.equal(
      resolveMobilePlatform({ platformOs: "web", userAgent: "Mozilla/5.0 (Phone; OpenHarmony 5.0) ArkWeb" }),
      "harmony",
    );
    assert.equal(resolveMobileAppVersion({ expoConfigVersion: "0.3.46-beta.30" }), "0.3.46-beta.30");

    const stop = startMobilePerfTelemetry();
    stop();
    const boot = getAppLogRingForTest().find((e) => e.kind === "sys.mobile_boot");
    assert.ok(boot, "sys.mobile_boot must be emitted on telemetry start");
    assert.equal(boot.data?.platform, "android");
    assert.notEqual(boot.data?.platform, "mobile");
    assert.equal(typeof boot.data?.appVersion, "string");
    assert.notEqual(boot.data?.appVersion, "0.0.0");
    assert.ok((boot.data?.appVersion as string).length >= 5);
  });

  test("2. perf.rpc, link.webrtc (zero n/ams), deduplicated app.boundary & applog secret/path redaction", () => {
    resetAppLogForTest();
    resetMobileRuntimeTelemetryForTest();
    mockPlatformOs = "ios";

    assert.equal(formatTelemetryMs(null), "n/a");
    assert.equal(formatTelemetryMs(undefined), "n/a");
    assert.equal(formatTelemetryMs(42.6), "43ms");

    recordMobileRpcPerf({ method: "session.events", transport: "relay", durationMs: 1250, ok: true, to: "h1", nowMs: 1_000 });
    recordMobileRpcPerf({ method: "portal.input", transport: "webrtc-p2p", durationMs: 45, ok: true, to: "h1", nowMs: 1_500 });
    assert.equal(flushMobileRpcPerfSummary(2_000), true);

    recordMobileWebRtcEvent({ phase: "probe_fail", to: "h1", p95Ms: null, lossRate: 0.33, reason: "burst_probe_failed" });
    const ring = getAppLogRingForTest();
    const slowRpc = ring.find((e) => e.kind === "perf.rpc" && e.level === "warn");
    const summaryRpc = ring.find((e) => e.kind === "perf.rpc" && e.data?.count === 2);
    const rtcEv = ring.find((e) => e.kind === "link.webrtc");
    assert.ok(slowRpc && slowRpc.data?.platform === "ios" && slowRpc.data?.appVersion);
    assert.ok(summaryRpc && summaryRpc.data?.p95Ms === 1250);
    assert.ok(rtcEv && !rtcEv.msg.includes("n/ams"), "link.webrtc must never produce malformed n/ams strings");

    // Deduplicated ErrorBoundary reporting
    const err = new Error("render crash in /Users/alice/secret/app.tsx");
    assert.equal(reportMobileErrorBoundary({ error: err, route: "/agent/chat", nowMs: 5_000 }), true);
    assert.equal(reportMobileErrorBoundary({ error: err, route: "/agent/chat", nowMs: 6_000 }), false, "burst duplicate must be deduplicated");
    const boundary = getAppLogRingForTest().find((e) => e.kind === "app.boundary");
    assert.ok(boundary);
    assert.equal(boundary.data?.platform, "ios");
    assert.doesNotMatch(boundary.msg, /\/Users\/alice/);

    // Redaction of URL-encoded paths and M-02 stream tickets / subprotocol tokens
    applog("warn", "link", "fail %2FUsers%2Falice%2Frepo ?ticket=hst_secretToken1234 herdr-ticket.hst_abc12345 herdr-auth.hp_liveSecret9999");
    const last = getAppLogRingForTest().at(-1)!;
    assert.doesNotMatch(last.msg, /%2FUsers%2Falice/i);
    assert.doesNotMatch(last.msg, /hst_secretToken1234|hst_abc12345|hp_liveSecret9999/);
  });
});

describe("M-02: Token-Free Relay WS/Notify Secure Auth Contract & Legacy Relay Fallback", () => {
  test("1. Native iOS/Android uses Authorization header with zero URL ?token=; Web/HarmonyOS uses stream-ticket + Sec-WebSocket-Protocol with 404 fallback", async () => {
    assert.equal(supportsCustomWsHeaders("ios"), true);
    assert.equal(supportsCustomWsHeaders("android"), true);
    assert.equal(supportsCustomWsHeaders("web"), false);
    assert.equal(supportsCustomWsHeaders("harmony"), false);

    // Strip any accidental token/ticket query params from clean WS URL builder
    const clean = buildCleanRelayWsUrl("https://pocket.example.com", "/v1/notify", { since: 123, token: "hp_leak", ticket: "hst_leak" });
    assert.equal(clean, "wss://pocket.example.com/v1/notify?since=123");

    const calls: Array<{ url: string; protocols: unknown; options: unknown }> = [];
    class MockWs {
      constructor(url: string, protocols?: unknown, options?: unknown) {
        calls.push({ url, protocols, options });
      }
    }

    // Native Android -> Authorization header, zero query token, zero ticket fetch
    let fetchCalls = 0;
    const nativeRes = await openAuthenticatedRelayWebSocket({
      server: "https://pocket.example.com",
      path: "/v1/ws",
      token: "hp_deviceToken1234",
      platformOs: "android",
      WebSocketCtor: MockWs as unknown as never,
      fetchImpl: (async () => { fetchCalls += 1; throw new Error("should not fetch"); }) as unknown as typeof fetch,
    });
    assert.equal(nativeRes.kind, "opened");
    assert.equal(nativeRes.result.authMode, "header");
    assert.equal(fetchCalls, 0);
    assert.equal(calls[0]!.url, "wss://pocket.example.com/v1/ws");
    assert.deepEqual(calls[0]!.options, { headers: { Authorization: "Bearer hp_deviceToken1234" } });

    // HarmonyOS / Web with upgraded Relay -> POST /v1/auth/stream-ticket -> Sec-WebSocket-Protocol
    const ticketFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), `https://pocket.example.com${RELAY_STREAM_TICKET_PATH}`);
      assert.equal((init?.headers as Record<string, string>).authorization, "Bearer hp_deviceToken1234");
      return new Response(
        JSON.stringify({ ticket: "hst_OneTimeTicket_99", expiresAt: Date.now() + 30_000, ttlMs: 30_000, scope: "ws" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const webRes = await openAuthenticatedRelayWebSocket({
      server: "https://pocket.example.com",
      path: "/v1/ws",
      token: "hp_deviceToken1234",
      platformOs: "harmony",
      WebSocketCtor: MockWs as unknown as never,
      fetchImpl: ticketFetch,
    });
    assert.equal(webRes.kind, "opened");
    assert.equal(webRes.result.authMode, "subprotocol_ticket");
    assert.equal(calls[1]!.url, "wss://pocket.example.com/v1/ws");
    assert.deepEqual(calls[1]!.protocols, [RELAY_WS_SUBPROTOCOL_V1, "herdr-ticket.hst_OneTimeTicket_99"]);

    // Legacy Relay (<= beta.29) returning 404 -> transparent fallback to ?token=
    const legacyRes = await openAuthenticatedRelayWebSocket({
      server: "https://pocket.example.com",
      path: "/v1/ws",
      token: "hp_deviceToken1234",
      platformOs: "web",
      WebSocketCtor: MockWs as unknown as never,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as typeof fetch,
    });
    assert.equal(legacyRes.kind, "opened");
    assert.equal(legacyRes.result.authMode, "legacy_query_token");
    assert.match(calls[2]!.url, /\?token=hp_deviceToken1234$/);

    // Revoked device (401) -> surfaces unauthorized without opening WS
    const unauthRes = await openAuthenticatedRelayWebSocket({
      server: "https://pocket.example.com",
      path: "/v1/ws",
      token: "hp_revoked",
      platformOs: "web",
      WebSocketCtor: MockWs as unknown as never,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
    });
    assert.equal(unauthRes.kind, "unauthorized");
  });

  test("2. Native Swift & Kotlin Notifier/VoiceCall sockets carry Authorization header and zero URL ?token= leaks", () => {
    for (const rel of [
      "../modules/pocket-native/ios/Notifier.swift",
      "../modules/pocket-native/ios/VoiceCall.swift",
      "../modules/pocket-native/android/src/main/java/dev/crosery/pocket/Notifier.kt",
      "../modules/pocket-native/android/src/main/java/dev/crosery/pocket/VoiceCall.kt",
    ]) {
      const src = readSrc(rel);
      assert.doesNotMatch(src, /[?&]token=/, `${rel} must never embed ?token= in WebSocket URL`);
      assert.match(src, /Authorization/, `${rel} must authenticate via Authorization header`);
    }
  });
});

describe("R-09: #129 Deferred UX Items, #116 P1 Mobile Terminal UX & Android APK Size Config", () => {
  test("1. #129 search-cancel restores prior scroll offset cleanly and cancels on user drag", () => {
    let st = createSearchScrollRestoreState();
    st = onSearchListScroll(st, { inSearch: false, offsetY: 420, contentHeight: 1800, viewportHeight: 640 }).state;
    st = onSearchModeTransition(st, true);
    assert.equal(st.pendingRestoreY, 420);

    // Exit search -> content grows -> emits single restore to 420
    st = onSearchModeTransition(st, false);
    const r1 = onSearchListContentSizeChange(st, { inSearch: false, contentHeight: 1200 });
    st = r1.state;
    assert.equal(r1.scrollToOffset, 420);

    // Premature Android clamp at smaller height replays 420 once
    const clamp = onSearchListScroll(st, { inSearch: false, offsetY: 200, contentHeight: 900, viewportHeight: 640 });
    st = clamp.state;
    assert.equal(clamp.replayRestoreOffset, 420);

    // Confirmed native arrival clears pending restore
    const arrived = onSearchListScroll(st, { inSearch: false, offsetY: 420, contentHeight: 1800, viewportHeight: 640 });
    st = arrived.state;
    assert.equal(arrived.replayRestoreOffset, null);
    assert.equal(st.pendingRestoreY, null);

    // User drag cancels pending restore immediately
    st = onSearchModeTransition(st, true);
    st = onSearchModeTransition(st, false);
    st = cancelSearchScrollRestore(st);
    assert.equal(onSearchListContentSizeChange(st, { inSearch: false, contentHeight: 1800 }).scrollToOffset, null);
  });

  test("2. #129 '需要你' banner strictly waits until target scrolls out of viewport", () => {
    // Unmeasured multi-row queue MUST NOT show banner prematurely
    assert.equal(
      resolveStrictOutOfViewportNeedsYouVisible({
        currentlyVisible: false,
        totalNeedsYou: 3,
        scrollOffsetY: 300,
        needsYouSectionBottomY: null,
      }),
      false,
    );
    // Single-row queue before measurement still waits past the single-row height threshold
    assert.equal(
      resolveStrictOutOfViewportNeedsYouVisible({
        currentlyVisible: false,
        totalNeedsYou: 1,
        scrollOffsetY: 120,
        needsYouSectionBottomY: null,
      }),
      false,
    );
    // Measured bottom=160 -> stays hidden while in view (y=120), reveals strictly once scrolled past (y=170)
    assert.equal(
      resolveStrictOutOfViewportNeedsYouVisible({
        currentlyVisible: false,
        totalNeedsYou: 1,
        scrollOffsetY: 120,
        needsYouSectionBottomY: 160,
      }),
      false,
    );
    assert.equal(
      resolveStrictOutOfViewportNeedsYouVisible({
        currentlyVisible: false,
        totalNeedsYou: 1,
        scrollOffsetY: 170,
        needsYouSectionBottomY: 160,
      }),
      true,
    );
  });

  test("3. #129 Android list-item selectable gating protects md.tsx, chat.tsx, and hot list components", () => {
    assert.equal(resolvePlatformTextSelectable(true, "android"), false);
    assert.equal(resolvePlatformTextSelectable(true, "ios"), true);
    assert.equal(resolvePlatformTextSelectable(true, "android", { inList: false }), true);

    for (const rel of [
      "../src/components/md.tsx",
      "../src/components/chat.tsx",
      "../src/components/experimental/ExperimentalActiveRoomView.tsx",
      "../src/components/MobileCommandCard.tsx",
      "../src/components/MobileAssistantActionCard.tsx",
      "../src/components/subagents.tsx",
      "../src/app/(tabs)/index.tsx",
    ]) {
      const src = readSrc(rel);
      assert.match(src, /resolvePlatformTextSelectable/, `${rel} must gate list selectable via resolvePlatformTextSelectable`);
    }
  });

  test("4. #116 P1 terminal paste safety guard prevents accidental multi-line/control execution and adapts viewport", () => {
    assert.equal(classifyTerminalPasteText("").kind, "empty");

    const single = classifyTerminalPasteText("git status");
    assert.equal(single.kind, "direct_safe");
    if (single.kind === "direct_safe") {
      assert.equal(single.safePayload, `${TERMINAL_BRACKETED_PASTE_START}git status${TERMINAL_BRACKETED_PASTE_END}`);
      assert.equal(single.safePayload.includes("\r"), false);
    }

    const multi = classifyTerminalPasteText("rm -rf /tmp/demo\necho done");
    assert.equal(multi.kind, "confirm_required");
    if (multi.kind === "confirm_required") {
      assert.equal(multi.reason, "multiline");
      assert.equal(multi.lineCount, 2);
    }

    // Embedded bracketed-paste breakout sequence must be neutralized and require confirmation
    const breakout = classifyTerminalPasteText(`hello\x1b[201~evil`);
    assert.equal(breakout.kind, "confirm_required");
    if (breakout.kind === "confirm_required") {
      assert.equal(breakout.reason, "control_chars");
      assert.equal(breakout.safePayload.indexOf(TERMINAL_BRACKETED_PASTE_END), breakout.safePayload.length - TERMINAL_BRACKETED_PASTE_END.length);
    }

    const guard = new TerminalPasteTapGuard(450);
    assert.equal(guard.allow(1_000), true);
    assert.equal(guard.allow(1_200), false, "rapid accidental double-tap must be suppressed");
    assert.equal(guard.allow(1_500), true);

    // Responsive terminal viewport: wide landscape fits 120 cols legibly; narrow portrait falls back to readable scroll mode
    const landscape = computeMobileTerminalViewport({
      containerWidth: 800,
      windowWidth: 844,
      windowHeight: 390,
      keyboardHeight: 0,
      cols: 120,
      cellRatio: 0.6,
      padPx: 12,
      preferredMode: null,
      userFontSize: 12.5,
    });
    assert.equal(landscape.isLandscape, true);
    assert.equal(landscape.mode, "fit");
    assert.ok(landscape.fontSize >= 9.5);

    const narrowPortrait = computeMobileTerminalViewport({
      containerWidth: 340,
      windowWidth: 350,
      windowHeight: 740,
      keyboardHeight: 300,
      cols: 160,
      cellRatio: 0.6,
      padPx: 12,
      preferredMode: null,
      userFontSize: 12.5,
    });
    assert.equal(narrowPortrait.mode, "read");
    assert.equal(narrowPortrait.compactChrome, true);
    assert.equal(computeTerminalCursorScrollX({ cursorCol: 100, cellWidth: 7.5, padPx: 12, viewportWidth: 340, currentScrollX: 0 }) > 0, true);
  });

  test("5. R-09 Android APK packaging plugin enables arm64-only + compressed jniLibs + bundle compression + resource shrinking", async () => {
    const mod = (await import("../plugins/withAndroidBuild.js")) as { default?: unknown };
    const plugin = mod.default ?? mod;
    const src = readSrc("../plugins/withAndroidBuild.js");
    for (const expected of [
      /reactNativeArchitectures:\s*"arm64-v8a"/,
      /"expo\.webp\.animated":\s*"true"/,
      /"expo\.useLegacyPackaging":\s*"true"/,
      /"android\.enableBundleCompression":\s*"true"/,
      /"android\.enableMinifyInReleaseBuilds":\s*"true"/,
      /"android\.enableShrinkResourcesInReleaseBuilds":\s*"true"/,
    ]) {
      assert.match(src, expected, `withAndroidBuild.js missing APK size optimization property: ${expected}`);
    }
    assert.equal(typeof plugin, "function");
  });
});
