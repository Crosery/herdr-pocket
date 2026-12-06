import assert from "node:assert/strict";
import test from "node:test";
import { buildReleaseManifest, isPrereleaseVersion } from "@herdr-pocket/protocol";
import { appVersion, checkReleaseUpdate } from "../src/lib/bridge.ts";
import { clientConfigStore } from "../src/lib/config.ts";
import { settingsStore } from "../src/lib/store.ts";
import {
  activeUpdateChannel,
  checkForUpdate,
  isDesktopUpdateBadgeVisible,
  notifyReleaseAvailable,
  shouldShowDesktopUpdatePrompt,
  updateStore,
} from "../src/lib/updates.ts";

const VERSION_BETA_ONE = "99.4.0-beta.1";
const VERSION_BETA_TWO = "99.4.0-beta.2";
const VERSION_BETA_TEN = "99.4.0-beta.10";
const VERSION_STABLE_NEW = "99.4.0";

function desktopManifest(ver: string) {
  return buildReleaseManifest({
    releaseVersion: ver,
    sums: {
      [`herdr-pocket-${ver}.tar.gz`]: "a".repeat(64),
      [`herdr-pocket-${ver}-macos-arm64.dmg`]: "b".repeat(64),
      [`herdr-pocket-${ver}-macos-x64.dmg`]: "c".repeat(64),
      [`herdr-pocket-${ver}-windows-x64-setup.exe`]: "d".repeat(64),
      [`herdr-pocket-${ver}-linux-x64.AppImage`]: "e".repeat(64),
    },
  });
}

test("Desktop stable channel NEVER shows popup/badge or triggers update when latest release is a Beta prerelease", async () => {
  const realFetch = globalThis.fetch;
  const prevServer = settingsStore.get().server;
  const prevUpdateCfg = clientConfigStore.get().config.update;
  const prevUpdateState = updateStore.get();

  settingsStore.set({ server: "" });
  clientConfigStore.set((prev) => ({
    ...prev,
    config: {
      ...prev.config,
      update: { ...prev.config.update, channel: "stable", region: "global", preferredSource: "direct", mirrors: [] },
    },
  }));
  updateStore.set({
    checking: false,
    info: null,
    error: null,
    installPhase: "idle",
    dismissedVersion: null,
    minimized: false,
    supersededFrom: null,
    manualNotice: null,
  });

  const currentStable = appVersion();
  const stableManifest = desktopManifest(currentStable);
  const betaOneManifest = desktopManifest(VERSION_BETA_ONE);
  const betaTenManifest = desktopManifest(VERSION_BETA_TEN);
  const stableNextManifest = desktopManifest(VERSION_STABLE_NEW);

  let releaseList: Array<{ tag_name: string; draft: boolean; prerelease: boolean; body: string; assets: unknown[] }> = [
    { tag_name: `v${VERSION_BETA_TWO}`, draft: false, prerelease: true, body: "Beta 2", assets: [] },
    { tag_name: `v${VERSION_BETA_TEN}`, draft: false, prerelease: true, body: "Beta 10", assets: [] },
    { tag_name: `v${VERSION_BETA_ONE}`, draft: false, prerelease: true, body: "Beta 1", assets: [] },
    { tag_name: `v${currentStable}`, draft: false, prerelease: false, body: "Current stable", assets: [] },
  ];
  let latestStableManifest = stableManifest;
  let fetchCalls = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const u = String(input);
    fetchCalls += 1;
    if (u.includes("/releases?per_page=")) {
      return new Response(JSON.stringify(releaseList), { status: 200 });
    }
    if (u.endsWith("/releases/latest/download/RELEASE-MANIFEST.json")) {
      return new Response(JSON.stringify(latestStableManifest), { status: 200 });
    }
    if (u.endsWith(`/releases/download/v${VERSION_BETA_ONE}/RELEASE-MANIFEST.json`)) {
      return new Response(JSON.stringify(betaOneManifest), { status: 200 });
    }
    if (u.endsWith(`/releases/download/v${VERSION_BETA_TEN}/RELEASE-MANIFEST.json`)) {
      return new Response(JSON.stringify(betaTenManifest), { status: 200 });
    }
    if (u.endsWith(`/releases/download/v${VERSION_STABLE_NEW}/RELEASE-MANIFEST.json`)) {
      return new Response(JSON.stringify(stableNextManifest), { status: 200 });
    }
    if (u.endsWith("/RELEASE-NOTES.md")) {
      return new Response("# Release Notes\n- Test note\n", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Default stable auto check: beta exists on GitHub, but stable channel sees NO update, NO popup, NO badge!
    assert.equal(activeUpdateChannel(currentStable), "stable");
    const autoStable = await checkForUpdate("auto");
    assert.equal(autoStable?.hasUpdate, false, "stable auto check must NOT report beta prerelease as available");
    assert.equal(shouldShowDesktopUpdatePrompt(updateStore.get(), "stable"), false);
    assert.equal(isDesktopUpdateBadgeVisible(updateStore.get(), "stable"), false);

    // 2. Push notification for a Beta prerelease MUST be completely ignored on stable channel
    const callsBeforePush = fetchCalls;
    notifyReleaseAvailable(VERSION_BETA_TEN);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, callsBeforePush, "notifyReleaseAvailable must ignore beta prerelease on stable channel");
    assert.equal(shouldShowDesktopUpdatePrompt(updateStore.get(), "stable"), false);

    // 3. Even if a mirror/relay somehow returned a prerelease while channel=stable, checkReleaseUpdate rejects it!
    const rejectedStable = await checkReleaseUpdate({
      region: "global",
      preferredSource: "direct",
      mirrors: [],
      channel: "stable",
      minExpectedVersion: VERSION_BETA_TEN,
    });
    assert.equal(rejectedStable.hasUpdate, false);
    assert.equal(isPrereleaseVersion(rejectedStable.latest), false);

    // 4. Stable user manually clicks "检查测试版更新" in Settings: discovers 99.4.0-beta.10 (NOT beta.2!),
    //    visible inside Settings, yet floating auto-popup & status badge stay suppressed on stable channel while idle!
    const manualBeta = await checkForUpdate("manual", undefined, "beta");
    assert.equal(manualBeta?.hasUpdate, true);
    assert.equal(manualBeta?.latest, VERSION_BETA_TEN);
    assert.equal(manualBeta?.prerelease, true);
    assert.equal(shouldShowDesktopUpdatePrompt(updateStore.get(), "stable"), false);
    assert.equal(isDesktopUpdateBadgeVisible(updateStore.get(), "stable"), false);

    // 5. User opts into Beta channel in Settings -> Beta prompt & badge are enabled, and discovers 99.4.0-beta.10!
    clientConfigStore.set((prev) => ({
      ...prev,
      config: { ...prev.config, update: { ...prev.config.update, channel: "beta" } },
    }));
    assert.equal(activeUpdateChannel(currentStable), "beta");
    assert.equal(shouldShowDesktopUpdatePrompt(updateStore.get(), "beta"), true);
    assert.equal(isDesktopUpdateBadgeVisible(updateStore.get(), "beta"), true);

    // 6. Once stable 99.4.0 ships, BOTH beta-channel and stable-channel users discover & prompt for 99.4.0!
    latestStableManifest = stableNextManifest;
    releaseList = [
      { tag_name: `v${VERSION_STABLE_NEW}`, draft: false, prerelease: false, body: "Official 99.4.0", assets: [] },
      ...releaseList,
    ];

    const betaUpgradedToStable = await checkForUpdate("manual");
    assert.equal(betaUpgradedToStable?.hasUpdate, true);
    assert.equal(betaUpgradedToStable?.latest, VERSION_STABLE_NEW);
    assert.equal(betaUpgradedToStable?.prerelease, false);

    clientConfigStore.set((prev) => ({
      ...prev,
      config: { ...prev.config, update: { ...prev.config.update, channel: "stable" } },
    }));
    const stableUpgraded = await checkForUpdate("auto");
    assert.equal(stableUpgraded?.hasUpdate, true);
    assert.equal(stableUpgraded?.latest, VERSION_STABLE_NEW);
    assert.equal(stableUpgraded?.prerelease, false);
    assert.equal(shouldShowDesktopUpdatePrompt(updateStore.get(), "stable"), true);
    assert.equal(isDesktopUpdateBadgeVisible(updateStore.get(), "stable"), true);
  } finally {
    globalThis.fetch = realFetch;
    settingsStore.set({ server: prevServer });
    clientConfigStore.set((prev) => ({
      ...prev,
      config: { ...prev.config, update: prevUpdateCfg },
    }));
    updateStore.set(prevUpdateState);
  }
});
