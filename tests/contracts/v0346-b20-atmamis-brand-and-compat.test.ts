import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import {
  PRODUCT_DISPLAY_NAME,
  PRODUCT_LEGACY_NAME,
  PRODUCT_RELEASE_TITLE_PREFIX,
  RELEASE_REPO,
} from "../../packages/protocol/src/index.ts";
import { renderReleaseNotes } from "../../scripts/prepare-release.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");
const readJson = <T = Record<string, unknown>>(rel: string) => JSON.parse(readRepo(rel)) as T;

describe("T-032 Atmamis unified brand display name", () => {
  test("protocol exports canonical Atmamis display constants while keeping RELEASE_REPO anchored", () => {
    assert.equal(PRODUCT_DISPLAY_NAME, "Atmamis");
    assert.equal(PRODUCT_LEGACY_NAME, "Herdr Pocket");
    assert.equal(PRODUCT_RELEASE_TITLE_PREFIX, "Atmamis");
    assert.equal(RELEASE_REPO, "atmamis/atmamis");
  });

  test("desktop HTML, PWA manifest, voice HUD, Tauri window title & macOS Info.plist display Atmamis", () => {
    const html = readRepo("apps/desktop/index.html");
    assert.match(html, /<title>Atmamis<\/title>/);
    assert.match(html, /name="apple-mobile-web-app-title"\s+content="Atmamis"/);
    assert.match(html, /name="application-name"\s+content="Atmamis"/);

    const manifest = readJson<{ name: string; short_name: string }>("apps/desktop/public/manifest.webmanifest");
    assert.equal(manifest.name, "Atmamis");
    assert.equal(manifest.short_name, "Atmamis");

    const voiceHud = readRepo("apps/desktop/public/voice-hud.html");
    assert.match(voiceHud, /<title>Atmamis · 小羊实时通话<\/title>/);

    const tauriConf = readJson<{
      productName: string;
      identifier: string;
      app: { windows: Array<{ title: string }> };
      bundle: { shortDescription: string };
    }>("apps/desktop/src-tauri/tauri.conf.json");
    assert.equal(tauriConf.app.windows[0]?.title, "Atmamis");
    assert.match(tauriConf.bundle.shortDescription, /^Atmamis\b/);

    const plist = readRepo("apps/desktop/src-tauri/Info.plist");
    assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Atmamis<\/string>/);

    // Desktop UI surfaces: sidebar topbar, about, settings, onboarding, pairing, H5 web
    assert.ok(readRepo("apps/desktop/src/shell/ShellSidebar.tsx").includes(">Atmamis<"));
    assert.ok(readRepo("apps/desktop/src/components/Sidebar.tsx").includes(">Atmamis<"));
    assert.ok(readRepo("apps/desktop/src/App.tsx").includes('h5-auth-title">Atmamis<'));
    assert.ok(readRepo("apps/desktop/src/views/OnboardingView.tsx").includes("欢迎使用 Atmamis"));
    assert.ok(readRepo("apps/desktop/src/views/settings/Panes.tsx").includes("Atmamis v{currentVer}"));
    assert.ok(readRepo("apps/desktop/src/views/settings/FramePanes.tsx").includes("Atmamis · 空间、对话与面板全局字体预览"));
    assert.ok(readRepo("apps/desktop/src/components/PairPhoneModal.tsx").includes("在手机上打开 Atmamis"));
    assert.ok(readRepo("apps/desktop/src/mobile/PhoneSettingsWeb.tsx").includes("<strong>Atmamis</strong>"));
    assert.ok(readRepo("apps/desktop/src/mobile/MobileSidebarDrawer.tsx").includes(">Atmamis<"));
    assert.ok(readRepo("apps/desktop/src/components/H5InstallAppCard.tsx").includes("把 Atmamis 加到手机桌面"));
  });

  test("mobile Expo app, mobile screens, and HarmonyOS NEXT app strings display Atmamis", () => {
    const appJson = readJson<{
      expo: {
        name: string;
        slug: string;
        scheme: string;
        ios: { bundleIdentifier: string };
        android: { package: string };
      };
    }>("apps/mobile/app.json");
    assert.equal(appJson.expo.name, "Atmamis");

    assert.ok(readRepo("apps/mobile/src/app/connect.tsx").includes(">Atmamis<"));
    assert.ok(readRepo("apps/mobile/src/app/(tabs)/settings.tsx").includes("ExperimentalSettingsScreen"));
    assert.ok(readRepo("apps/mobile/src/components/Sidebar.tsx").includes(">Atmamis<"));
    assert.ok(
      readRepo("apps/mobile/src/components/experimental/ExperimentalSettingsScreen.tsx").includes(
        "Atmamis v${currentVersion()}",
      ),
    );
    assert.ok(readRepo("apps/mobile/src/components/UpdatePrompt.tsx").includes("Atmamis v${release?.version"));
    assert.ok(readRepo("apps/mobile/src/app/scan.tsx").includes("这不是 Atmamis 的二维码哦"));
    assert.ok(readRepo("apps/mobile/src/app/pair-new.tsx").includes("用 Atmamis 打开这个链接就能连上"));

    const harmonyAppStr = readJson<{ string: Array<{ name: string; value: string }> }>(
      "apps/harmony/AppScope/resources/base/element/string.json",
    );
    assert.equal(harmonyAppStr.string.find((s) => s.name === "app_name")?.value, "Atmamis");

    const harmonyEntryStr = readJson<{ string: Array<{ name: string; value: string }> }>(
      "apps/harmony/entry/src/main/resources/base/element/string.json",
    );
    assert.equal(harmonyEntryStr.string.find((s) => s.name === "EntryAbility_label")?.value, "Atmamis");
    assert.equal(harmonyEntryStr.string.find((s) => s.name === "EntryAbility_desc")?.value, "Atmamis");
  });

  test("README, public docs, website, and release note generator use Atmamis titles with zero P2P wording", () => {
    const readmeEn = readRepo("README.md");
    const readmeZh = readRepo("README.zh-CN.md");
    assert.match(readmeEn, /<h1 align="center">Atmamis<\/h1>/);
    assert.match(readmeZh, /<h1 align="center">Atmamis<\/h1>/);
    assert.equal(/\bP2P\b/i.test(readmeEn), false, "README.md must contain zero P2P wording");
    assert.equal(/\bP2P\b/i.test(readmeZh), false, "README.zh-CN.md must contain zero P2P wording");

    assert.match(readRepo("apps/site/index.html"), /<title>Atmamis · 多端统一的 Agent 控制台<\/title>/);
    assert.match(readRepo("apps/site/src/config.ts"), /name:\s*"Atmamis"/);
    assert.match(readRepo("docs/README.md"), /^# Atmamis documentation/m);
    assert.match(readRepo("docs/deploy/updates.md"), /# Atmamis vX\.Y\.Z 更新公告/);

    const notes = renderReleaseNotes({
      version: "0.3.46-beta.20",
      prevTag: "v0.3.46-beta.19",
      subjects: ["feat(brand): rename display surfaces to Atmamis"],
    });
    assert.match(notes, /^# Atmamis v0\.3\.46-beta\.20 发布说明/m);

    const releaseYml = readRepo(".github/workflows/release.yml");
    assert.ok(releaseYml.includes('--title "Atmamis $VERSION"'));
  });
});

describe("T-032 100% backward-compatibility anchors (zero breaking migration)", () => {
  test("native identifiers, URL scheme, CLI binaries, config/state paths, and localStorage keys remain intact", () => {
    // 1. Mobile & Harmony package/bundle identifiers & scheme
    const appJson = readJson<{
      expo: {
        slug: string;
        scheme: string;
        ios: { bundleIdentifier: string };
        android: { package: string };
      };
    }>("apps/mobile/app.json");
    assert.equal(appJson.expo.android.package, "dev.crosery.herdrpocket");
    assert.equal(appJson.expo.ios.bundleIdentifier, "dev.crosery.herdrpocket");
    assert.equal(appJson.expo.scheme, "herdrpocket");

    const harmonyAppJson = readJson<{ app: { bundleName: string } }>("apps/harmony/AppScope/app.json5");
    assert.equal(harmonyAppJson.app.bundleName, "dev.crosery.herdrpocket");

    // 2. Tauri identifier remains anchored while productName upgrades to Atmamis (with updater dual-read & macOS bundle migration)
    const tauriConf = readJson<{ productName: string; identifier: string }>("apps/desktop/src-tauri/tauri.conf.json");
    assert.equal(tauriConf.identifier, "dev.crosery.herdrpocket.desktop");
    assert.equal(tauriConf.productName, "Atmamis");

    const plist = readRepo("apps/desktop/src-tauri/Info.plist");
    assert.ok(plist.includes("<string>dev.crosery.herdrpocket.desktop</string>"));
    assert.ok(plist.includes("<string>herdrpocket</string>"));

    // 3. CLI binaries: atma & hrp & herdr-pocket coexist
    const hostdPkg = readJson<{ bin: Record<string, string> }>("apps/hostd/package.json");
    assert.ok(hostdPkg.bin.atma, "atma CLI bin must exist");
    assert.ok(hostdPkg.bin.hrp, "hrp CLI bin must remain compatible");
    assert.ok(hostdPkg.bin["herdr-pocket"], "herdr-pocket CLI bin must remain compatible");
    assert.equal(existsSync(resolve(REPO_ROOT, "apps/hostd", hostdPkg.bin.atma)), true);
    assert.equal(existsSync(resolve(REPO_ROOT, "apps/hostd", hostdPkg.bin.hrp)), true);

    // 4. Legacy config & state directories (~/.config/herdr-pocket & ~/.local/state/herdr-pocket)
    const updatePaths = readRepo("packages/update/src/paths.ts");
    assert.ok(updatePaths.includes("herdr-pocket"));
    assert.ok(updatePaths.includes("HERDR_POCKET_HOME"));
    assert.ok(updatePaths.includes("ATMA_HOME"));

    // 5. Existing localStorage persistence keys untouched
    const desktopHtml = readRepo("apps/desktop/index.html");
    assert.ok(desktopHtml.includes('localStorage.getItem("herdr-pocket-client-prefs-v1")'));
    assert.ok(desktopHtml.includes('localStorage.getItem("herdr-pocket-client-theme")'));
    assert.ok(desktopHtml.includes('localStorage.getItem("herdr-pocket-theme-boot-v1")'));

    const swJs = readRepo("apps/desktop/public/sw.js");
    assert.ok(swJs.includes("herdr-pocket-shell-v34"));
  });
});
