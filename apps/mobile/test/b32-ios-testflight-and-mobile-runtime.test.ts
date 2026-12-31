/**
 * Regression suite for iOS TestFlight update discovery/launch and live iOS runtime fixes:
 * 1. Recovering `-beta.N` when Apple strips CFBundleShortVersionString (ITMS-90060).
 * 2. Enabling iOS release checks (`manifestToIosRelease`, `selectIosReleaseFromGithubList`) and
 *    1-tap TestFlight jump (`openIosTestFlightApp` with `itms-beta://` + fallbacks).
 * 3. Suppressing fake `perf.freeze` / `perf.tap` alerts on iOS app-switch background/resume.
 * 4. Preventing 30-min WebRTC P2P eviction on the first elevated-RTT wake-up pong after iOS resume.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

type AppStateListener = (state: string) => void;
const appStateMock = {
  currentState: "active",
  listeners: new Set<AppStateListener>(),
  emit(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};

const linkingMock = {
  canOpenCalls: [] as string[],
  openCalls: [] as string[],
  canOpenResult: true,
  failUrls: new Set<string>(),
  reset() {
    this.canOpenCalls = [];
    this.openCalls = [];
    this.canOpenResult = true;
    this.failUrls.clear();
  },
};

const applogRecords: Array<{ level: string; tag: string; message: string; data?: Record<string, unknown> }> = [];

const nodeModule = "node:module";
const { registerHooks } = (await import(nodeModule)) as {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, c: Record<string, unknown>) => { format: string; source: string; shortCircuit?: boolean },
    ) => { format: string; source: string; shortCircuit?: boolean };
  }) => { deregister: () => void };
};

const g = globalThis as Record<string, unknown>;
g.__b32IosAppStateMock = appStateMock;
g.__b32IosLinkingMock = linkingMock;
g.__b32IosApplogRecords = applogRecords;

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mobileSrcRoot = new URL("../src/", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(protoUrl, context);
    }
    if (specifier === "react-native") {
      return { url: "b32-stub:react-native", shortCircuit: true };
    }
    if (specifier === "expo-application") {
      return { url: "b32-stub:expo-application", shortCircuit: true };
    }
    if (specifier === "expo-constants") {
      return { url: "b32-stub:expo-constants", shortCircuit: true };
    }
    if (specifier === "./applog" && context.parentURL?.includes("/apps/mobile/src/lib/")) {
      return { url: "b32-stub:applog", shortCircuit: true };
    }
    if (specifier === "../../modules/pocket-native" && context.parentURL?.includes("/apps/mobile/src/lib/")) {
      return { url: "b32-stub:pocket-native", shortCircuit: true };
    }
    if (specifier === "./mock" && context.parentURL?.includes("/apps/mobile/src/lib/")) {
      return { url: "b32-stub:mock", shortCircuit: true };
    }
    if (specifier === "./store" && context.parentURL?.includes("/apps/mobile/src/lib/")) {
      return { url: "b32-stub:store", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith(mobileSrcRoot.href) &&
      !/\.[a-z]+$/i.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "b32-stub:react-native") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const st = globalThis.__b32IosAppStateMock;
          const lk = globalThis.__b32IosLinkingMock;
          export const Platform = { OS: "ios", Version: "18.4" };
          export const AppState = {
            get currentState() { return st.currentState; },
            addEventListener(_type, fn) {
              st.listeners.add(fn);
              return { remove() { st.listeners.delete(fn); } };
            },
          };
          export const Dimensions = { get: () => ({ width: 393, height: 852 }) };
          export const PixelRatio = { get: () => 3 };
          export const Linking = {
            canOpenURL: async (u) => { lk.canOpenCalls.push(u); return lk.canOpenResult; },
            openURL: async (u) => {
              lk.openCalls.push(u);
              if (lk.failUrls.has(u)) throw new Error("openURL blocked");
              return true;
            },
          };
          export default { Platform, AppState, Dimensions, PixelRatio, Linking };
        `,
      };
    }
    if (url === "b32-stub:expo-application") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const nativeApplicationVersion = "0.3.46";
          export const nativeBuildVersion = "304630.287.1";
          export default { nativeApplicationVersion, nativeBuildVersion };
        `,
      };
    }
    if (url === "b32-stub:expo-constants") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export default { expoConfig: { version: "0.3.46-beta.30" } };
        `,
      };
    }
    if (url === "b32-stub:applog") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const DEFERRED_LOG_UPLOAD_MS = 1000;
          export function applog(level, tag, message, data) {
            globalThis.__b32IosApplogRecords.push({ level, tag, message, data });
          }
        `,
      };
    }
    if (url === "b32-stub:pocket-native") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const PocketNative = {
            appVersion: () => "0.3.46",
            appBuild: () => "304630.287.1",
          };
        `,
      };
    }
    if (url === "b32-stub:mock") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function isMockServer() { return false; }`,
      };
    }
    if (url === "b32-stub:store") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const state = { server: "https://pocket.example.com", updateChannel: "beta", autoUpdateCheck: true, updateReminderDismissed: false };
          export const useSettings = { getState: () => state };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const updateChannel = await import("../src/lib/updateChannel.ts");
const iosTestFlight = await import("../src/lib/iosTestFlightUpdate.ts");
const updateMod = await import("../src/lib/update.ts");
const telemetryMeta = await import("../src/lib/mobileTelemetryMeta.ts");
const perfTelemetry = await import("../src/lib/perfTelemetry.ts");
const directMod = await import("../src/lib/direct.ts");

describe("iOS TestFlight version resolution, update detection & 1-tap launcher", () => {
  test("resolveInstalledMobileVersion recovers -beta.N when iOS strips CFBundleShortVersionString", () => {
    const viaExpo = updateChannel.resolveInstalledMobileVersion({
      nativeVersion: "0.3.46",
      expoVersion: "0.3.46-beta.30",
      buildNumber: "304630.287.1",
    });
    assert.equal(viaExpo, "0.3.46-beta.30");
    assert.ok(protocol.compareVersions("0.3.46-beta.31", viaExpo) > 0);

    // Fallback to encoded buildNumber slot even when expoConfig.version is absent.
    const viaBuildCode = updateChannel.resolveInstalledMobileVersion({
      nativeVersion: "0.3.46",
      expoVersion: "",
      buildNumber: "304630.287.1",
    });
    assert.equal(viaBuildCode, "0.3.46-beta.30");

    // Stable builds use slot 99 -> must remain stable "0.3.46", never misclassified as beta.
    const stable = updateChannel.resolveInstalledMobileVersion({
      nativeVersion: "0.3.46",
      expoVersion: "0.3.46",
      buildNumber: "304699.300.1",
    });
    assert.equal(stable, "0.3.46");

    // Telemetry metadata also resolves the full beta SemVer instead of stripped "0.3.46" when iOS PocketNative reports stripped CFBundleShortVersionString.
    const prevExpo = (globalThis as Record<string, unknown>).expo;
    try {
      (globalThis as Record<string, unknown>).expo = {
        modules: {
          PocketNative: {
            appVersion: () => "0.3.46",
            appBuild: () => "304630.287.1",
          },
        },
      };
      telemetryMeta.resetMobileTelemetryMetaForTest();
      telemetryMeta.registerMobileExpoConstants({
        expoConfig: { version: "0.3.46-beta.30", ios: { buildNumber: "304630.287.1" } },
        nativeBuildVersion: "304630.287.1",
      });
      assert.equal(telemetryMeta.resolveMobileAppVersion(), "0.3.46-beta.30");
      assert.equal(telemetryMeta.resolveMobileAppBuild(), "304630.287.1");
    } finally {
      (globalThis as Record<string, unknown>).expo = prevExpo;
      telemetryMeta.resetMobileTelemetryMetaForTest();
    }
  });

  test("manifestToIosRelease and selectIosReleaseFromGithubList respect channel eligibility and target itms-beta://", () => {
    const manifest = protocol.buildReleaseManifest({
      releaseVersion: "0.3.46-beta.31",
      sums: { "herdr-pocket-0.3.46-beta.31-ios-arm64.ipa": "b".repeat(64) },
    });
    assert.equal(updateChannel.manifestToIosRelease(manifest, "stable"), null);
    const betaManifestRel = updateChannel.manifestToIosRelease(manifest, "beta", "beta.31 notes");
    assert.ok(betaManifestRel);
    assert.equal(betaManifestRel.version, "0.3.46-beta.31");
    assert.equal(betaManifestRel.url, updateChannel.TESTFLIGHT_APP_URL);
    assert.equal(betaManifestRel.prerelease, true);

    const ghList = [
      {
        tag_name: "v0.3.46-beta.31",
        prerelease: true,
        draft: false,
        html_url: "https://github.com/Crosery/herdr-pocket/releases/tag/v0.3.46-beta.31",
        body: "beta.31 fixes",
        assets: [{ name: "herdr-pocket-0.3.46-beta.31-ios-arm64.ipa", size: 62_000_000 }],
      },
      {
        tag_name: "v0.3.45",
        prerelease: false,
        draft: false,
        html_url: "https://github.com/Crosery/herdr-pocket/releases/tag/v0.3.45",
        body: "stable release",
        assets: [],
      },
    ];
    assert.equal(updateChannel.selectIosReleaseFromGithubList(ghList, "stable")?.version, "0.3.45");
    assert.equal(updateChannel.selectIosReleaseFromGithubList(ghList, "beta")?.version, "0.3.46-beta.31");
  });

  test("openIosTestFlightApp opens itms-beta:// when supported and falls back cleanly otherwise", async () => {
    linkingMock.reset();
    linkingMock.canOpenResult = true;
    const directRes = await iosTestFlight.openIosTestFlightApp();
    assert.equal(directRes.opened, true);
    assert.equal(directRes.url, "itms-beta://");
    assert.deepEqual(linkingMock.canOpenCalls, ["itms-beta://"]);
    assert.deepEqual(linkingMock.openCalls, ["itms-beta://"]);

    linkingMock.reset();
    linkingMock.canOpenResult = false;
    const publicInvite = "https://testflight.apple.com/join/DemoCode123";
    const fallbackRes = await iosTestFlight.openIosTestFlightApp({ publicTestFlightUrl: publicInvite });
    assert.equal(fallbackRes.opened, true);
    assert.equal(fallbackRes.url, publicInvite);

    linkingMock.reset();
    linkingMock.canOpenResult = false;
    const storeRes = await iosTestFlight.openIosTestFlightApp({ publicTestFlightUrl: "https://evil.example.com/phish" });
    assert.equal(storeRes.opened, true);
    assert.equal(storeRes.url, updateChannel.TESTFLIGHT_STORE_FALLBACK_URL);

    assert.equal(
      iosTestFlight.formatIosVersionSummary("0.3.46-beta.30", "304630.287.1"),
      "v0.3.46-beta.30 (304630.287.1)（Beta 测试版）",
    );
    assert.equal(iosTestFlight.formatIosVersionSummary("0.3.46"), "v0.3.46（正式版）");
  });

  test("lib/update.ts recovers iOS beta version & build and jumps directly to TestFlight on downloadUpdate", async () => {
    assert.equal(updateMod.updatesSupported, false);
    assert.equal(updateMod.currentVersion(), "0.3.46-beta.30");
    assert.equal(updateMod.currentBuild(), "304630.287.1");
    assert.equal(updateMod.currentUpdateChannel(), "beta");

    linkingMock.reset();
    linkingMock.canOpenResult = true;
    await updateMod.downloadUpdate();
    assert.deepEqual(linkingMock.canOpenCalls, ["itms-beta://"]);
    assert.deepEqual(linkingMock.openCalls, ["itms-beta://"]);
  });
});

describe("Live iOS runtime stability: background-resume perf.freeze/perf.tap & WebRTC eviction guard", () => {
  test("makeMobileLagTracker ignores iOS app-switch background suspension and resume grace while reporting real freezes", () => {
    appStateMock.currentState = "active";
    let mono = 10_000;
    let wall = 1_760_000_000_000;
    const freezes: number[] = [];

    const tracker = perfTelemetry.makeMobileLagTracker({
      intervalMs: 250,
      thresholdMs: 800,
      monotonicNowMs: () => mono,
      wallNowMs: () => wall,
      onFreeze: (ms) => freezes.push(ms),
    });

    // Advance beyond initial resume grace in normal 250ms frames so steady-state tracking is armed.
    for (let i = 0; i < 8; i += 1) {
      mono += 250;
      wall += 250;
      assert.equal(tracker.tickNow(), 0);
    }

    // Simulate iOS app switch: inactive -> background for 66s where BOTH monotonic and wall clocks advance equally.
    appStateMock.emit("inactive");
    appStateMock.emit("background");
    mono += 66_000;
    wall += 66_000;
    assert.equal(tracker.tickNow(), 0);

    // Return to foreground: first tick + ticks within MOBILE_RESUME_FREEZE_GRACE_MS must NOT emit fake perf.freeze.
    appStateMock.emit("active");
    mono += 900;
    wall += 900;
    assert.equal(tracker.tickNow(), 0);
    assert.deepEqual(freezes, []);

    // Advance past MOBILE_RESUME_FREEZE_GRACE_MS in normal frames, then verify a genuine foreground JS stall IS caught.
    for (let i = 0; i < 8; i += 1) {
      mono += 250;
      wall += 250;
      assert.equal(tracker.tickNow(), 0);
    }
    mono += 1_500;
    wall += 1_500;
    const detected = tracker.tickNow();
    assert.ok(detected >= 1_200, `expected genuine freeze to be detected, got ${detected}`);
    assert.equal(freezes.length, 1);

    tracker.stop();
  });

  test("trackMobileTapResponsiveness drops suspended rAF callback across AppState transitions", () => {
    applogRecords.length = 0;
    appStateMock.currentState = "active";
    const rafQueue: Array<() => void> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origPerfNow = performance.now.bind(performance);
    let perfClock = 50_000;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(perfClock));
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    performance.now = () => perfClock;

    try {
      perfTelemetry.trackMobileTapResponsiveness("switch-tab");
      // App switches to background for 59s before rAF fires on resume.
      perfTelemetry.notifyMobileAppStateTransitionForPerf();
      perfClock += 59_000;
      rafQueue.shift()?.();
      assert.equal(applogRecords.filter((r) => r.tag === "perf.tap").length, 0);

      // Genuine foreground slow tap without AppState transition MUST still report perf.tap.
      perfClock += 2_000;
      perfTelemetry.trackMobileTapResponsiveness("heavy-button");
      perfClock += 260;
      rafQueue.shift()?.();
      const reported = applogRecords.filter((r) => r.tag === "perf.tap");
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.data?.target, "heavy-button");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      performance.now = origPerfNow;
    }
  });

  test("DirectLink ignores stale pre-suspend and resume-grace high-RTT WebRTC pongs but degrades in steady state", () => {
    let fakeNow = 1_760_000_000_000;
    const origDateNow = Date.now;
    Date.now = () => fakeNow;

    const degradedReasons: string[] = [];
    const fakeRtc = {
      open: true,
      onFrame: undefined as ((frame: Record<string, unknown>) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
      send: () => "sent" as const,
      close: () => {},
      sampleIceStats: async () => null,
    };

    const link = directMod.DirectLink.fromRtc(
      "host-ios-test",
      fakeRtc as unknown as Parameters<typeof directMod.DirectLink.fromRtc>[1],
      {
        onStream: () => {},
        onClose: () => {},
        onDegraded: (_link: unknown, reason: string) => degradedReasons.push(reason),
        getRelayRttMs: () => 25,
      },
    );

    try {
      const deliverPong = (echoedT: number) => {
        assert.ok(fakeRtc.onFrame, "DirectLink.fromRtc should attach onFrame");
        fakeRtc.onFrame({ type: "pong", t: echoedT });
      };

      // Suspend (app enters background) then resume 1.2s later.
      const preSuspendPingT = fakeNow - 50;
      link.setSuspended(true);
      fakeNow += 1_200;
      link.setSuspended(false);

      // 1) Stale pre-suspend pong arriving after resume (1250ms apparent RTT) MUST NOT evict/degrade WebRTC.
      deliverPong(preSuspendPingT);
      assert.deepEqual(degradedReasons, []);

      // 2) First wake-up pong 388ms after resume (inside MOBILE_RESUME_RTT_GRACE_MS) MUST NOT evict WebRTC.
      const wakePingT = fakeNow;
      fakeNow += 388;
      deliverPong(wakePingT);
      assert.deepEqual(degradedReasons, []);

      // 3) Steady-state high-RTT pong well after MOBILE_RESUME_RTT_GRACE_MS MUST still trigger degradation.
      fakeNow += directMod.MOBILE_RESUME_RTT_GRACE_MS + 1_000;
      const steadyPingT = fakeNow;
      fakeNow += 450;
      deliverPong(steadyPingT);
      assert.equal(degradedReasons.length, 1);
      assert.match(degradedReasons[0]!, /high-rtt-|proxy-hairpin:/);
    } finally {
      link.close();
      Date.now = origDateNow;
    }
  });
});
