import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildReleaseManifest, isPrereleaseVersion } from "@herdr-pocket/protocol";
import { appVersion } from "../src/lib/bridge.ts";
import { clientConfigStore } from "../src/lib/config.ts";
import { settingsStore } from "../src/lib/store.ts";
import * as updatesMod from "../src/lib/updates.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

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

test("REPRO: stable binary on Beta channel must NEVER display Beta 测试版 or 已是最新测试版本", async () => {
  const realFetch = globalThis.fetch;
  const prevServer = settingsStore.get().server;
  const prevUpdateCfg = clientConfigStore.get().config.update;
  const prevUpdateState = updatesMod.updateStore.get();

  const currentVer = appVersion();
  const currentIsBeta = isPrereleaseVersion(currentVer);
  const manifest = desktopManifest(currentVer);

  settingsStore.set({ server: "" });
  clientConfigStore.set((prev) => ({
    ...prev,
    config: {
      ...prev.config,
      update: { ...prev.config.update, channel: "beta", region: "global", preferredSource: "direct", mirrors: [] },
    },
  }));
  updatesMod.updateStore.set({
    checking: false,
    info: null,
    error: null,
    installPhase: "idle",
    dismissedVersion: null,
    minimized: false,
    supersededFrom: null,
    manualNotice: null,
  });

  globalThis.fetch = (async (input: string | URL) => {
    const u = String(input);
    if (u.includes("/releases?per_page=")) {
      return new Response(
        JSON.stringify([
          { tag_name: `v${currentVer}`, draft: false, prerelease: currentIsBeta, body: "Current release", assets: [] },
        ]),
        { status: 200 },
      );
    }
    if (u.endsWith("/RELEASE-MANIFEST.json")) {
      return new Response(JSON.stringify(manifest), { status: 200 });
    }
    if (u.endsWith("/RELEASE-NOTES.md")) {
      return new Response("# Release Notes\n", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const info = await updatesMod.checkForUpdate("manual", undefined, "beta");
    assert.ok(info, "manual update check should resolve info");
    assert.equal(info.hasUpdate, false);

    const notice = updatesMod.updateStore.get().manualNotice ?? "";
    if (!currentIsBeta) {
      assert.match(notice, /正式版/, `stable ${currentVer} on beta channel must report 正式版, got: ${notice}`);
      assert.doesNotMatch(notice, /测试版/, `stable ${currentVer} on beta channel must NOT report 测试版, got: ${notice}`);
    } else {
      assert.match(notice, /测试版/, `prerelease ${currentVer} should report 测试版, got: ${notice}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    settingsStore.set({ server: prevServer });
    clientConfigStore.set((prev) => ({
      ...prev,
      config: { ...prev.config, update: prevUpdateCfg },
    }));
    updatesMod.updateStore.set(prevUpdateState);
  }
});

test("version badge & up-to-date status strictly follow actual version type across all 4 channel x binary quadrants", () => {
  const describeInstalledVersionBadge = (updatesMod as Record<string, unknown>).describeInstalledVersionBadge as
    | ((v: string) => { isBeta: boolean; label: string; tone: string })
    | undefined;
  const formatUpToDateStatus = (updatesMod as Record<string, unknown>).formatUpToDateStatus as
    | ((info: { current: string; latest: string; prerelease?: boolean }, suffix?: string) => string)
    | undefined;
  const formatUpToDateNotice = (updatesMod as Record<string, unknown>).formatUpToDateNotice as
    | ((info: { current: string; latest: string; prerelease?: boolean }) => string)
    | undefined;
  const formatUpToDateToast = (updatesMod as Record<string, unknown>).formatUpToDateToast as
    | ((info: { current: string; latest: string; prerelease?: boolean }) => string)
    | undefined;

  assert.equal(typeof describeInstalledVersionBadge, "function", "describeInstalledVersionBadge must be exported");
  assert.equal(typeof formatUpToDateStatus, "function", "formatUpToDateStatus must be exported");
  assert.equal(typeof formatUpToDateNotice, "function", "formatUpToDateNotice must be exported");
  assert.equal(typeof formatUpToDateToast, "function", "formatUpToDateToast must be exported");

  // Quadrant 1 & 2: Installed stable 0.3.36 (regardless of whether channel is stable or beta)
  assert.deepEqual(describeInstalledVersionBadge!("0.3.36"), {
    isBeta: false,
    label: "正式版",
    tone: "mint",
  });
  assert.equal(
    formatUpToDateStatus!({ current: "0.3.36", latest: "0.3.36", prerelease: false }, "（刚刚检查）"),
    "已是最新正式版本 v0.3.36（刚刚检查）",
  );
  assert.equal(
    formatUpToDateNotice!({ current: "0.3.36", latest: "0.3.36", prerelease: false }),
    "当前已是最新正式版 v0.3.36",
  );
  assert.equal(
    formatUpToDateToast!({ current: "0.3.36", latest: "0.3.36", prerelease: false }),
    "已是最新正式版",
  );

  // Quadrant 3: Installed prerelease 0.3.37-beta.1 matching latest beta
  assert.deepEqual(describeInstalledVersionBadge!("0.3.37-beta.1"), {
    isBeta: true,
    label: "Beta 测试版",
    tone: "lav",
  });
  assert.deepEqual(describeInstalledVersionBadge!("v0.3.37-rc.2"), {
    isBeta: true,
    label: "Beta 测试版",
    tone: "lav",
  });
  assert.equal(
    formatUpToDateStatus!({ current: "0.3.37-beta.1", latest: "0.3.37-beta.1", prerelease: true }, "（刚刚检查）"),
    "已是最新测试版本 v0.3.37-beta.1（刚刚检查）",
  );
  assert.equal(
    formatUpToDateNotice!({ current: "0.3.37-beta.1", latest: "0.3.37-beta.1", prerelease: true }),
    "当前已是最新测试版 v0.3.37-beta.1",
  );
  assert.equal(
    formatUpToDateToast!({ current: "0.3.37-beta.1", latest: "0.3.37-beta.1", prerelease: true }),
    "已是最新测试版",
  );

  // Quadrant 4: Installed prerelease 0.3.37-beta.1 ahead of latest stable 0.3.36 (e.g. switched back to stable channel)
  assert.equal(
    formatUpToDateStatus!({ current: "0.3.37-beta.1", latest: "0.3.36", prerelease: false }, "（刚刚检查）"),
    "当前测试版 v0.3.37-beta.1 已高于最新正式版 v0.3.36（刚刚检查）",
  );
  assert.equal(
    formatUpToDateNotice!({ current: "0.3.37-beta.1", latest: "0.3.36", prerelease: false }),
    "当前测试版 v0.3.37-beta.1 已高于最新正式版 v0.3.36",
  );
  assert.equal(
    formatUpToDateToast!({ current: "0.3.37-beta.1", latest: "0.3.36", prerelease: false }),
    "当前测试版 v0.3.37-beta.1 已高于最新正式版",
  );

  // Edge case: Installed stable 0.3.36 while stale mirror still reports older 0.3.36-beta.4
  assert.equal(
    formatUpToDateStatus!({ current: "0.3.36", latest: "0.3.36-beta.4", prerelease: true }),
    "当前版本 v0.3.36 已是最新",
  );
  assert.equal(
    formatUpToDateToast!({ current: "0.3.36", latest: "0.3.36-beta.4", prerelease: true }),
    "当前版本已是最新",
  );
});

test("guardrail: Desktop & Mobile settings UI must never leak optedBeta / channel into installed version badge or up-to-date copy", () => {
  const desktopPanes = readFileSync(resolve(repoRoot, "apps/desktop/src/views/settings/Panes.tsx"), "utf8");
  const desktopUpdates = readFileSync(resolve(repoRoot, "apps/desktop/src/lib/updates.ts"), "utf8");
  const mobileSettings = readFileSync(resolve(repoRoot, "apps/mobile/src/app/(tabs)/settings.tsx"), "utf8");

  assert.doesNotMatch(
    desktopPanes,
    /runningBeta\s*\|\|\s*optedBeta|optedBeta\s*\|\|\s*runningBeta/,
    "Desktop Panes.tsx must not combine runningBeta || optedBeta for installed version badge",
  );
  assert.doesNotMatch(
    desktopPanes,
    /st\.info\.channel\s*===\s*"beta"\s*\?\s*"测试"/,
    "Desktop Panes.tsx must not use st.info.channel === 'beta' to say 已是最新测试版本",
  );
  assert.doesNotMatch(
    desktopPanes,
    /activeChannel\s*===\s*"beta"\s*\?\s*"已是最新测试版"/,
    "Desktop Panes.tsx must not use activeChannel === 'beta' for up-to-date toast",
  );
  assert.match(desktopPanes, /describeInstalledVersionBadge\(/);
  assert.match(desktopPanes, /formatUpToDateStatus\(/);
  assert.match(desktopPanes, /formatUpToDateToast\(/);

  assert.doesNotMatch(
    desktopUpdates,
    /effectiveCh\s*===\s*"beta"\s*\?\s*`当前已是最新测试版/,
    "Desktop updates.ts must not use effectiveCh === 'beta' to emit 当前已是最新测试版",
  );
  assert.match(desktopUpdates, /formatUpToDateNotice\(/);

  assert.doesNotMatch(
    mobileSettings,
    /已经是最新\$\{optedBeta\s*\|\|\s*runningBeta/,
    "Mobile settings.tsx must not use optedBeta to label installed version as 最新测试版",
  );
  assert.doesNotMatch(
    mobileSettings,
    /\)\s*:\s*runningBeta\s*\|\|\s*optedBeta\s*\?/,
    "Mobile settings.tsx must not show Beta badge on a stable binary merely because optedBeta is true",
  );
});
