/**
 * Permanent cross-package regression suite for v0.3.0.
 *
 * Paired ledger: `tests/bugs/v030-opencu-egoparity-pip-cursor-gallery-qa-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v030-opencu-egoparity-pip-cursor-gallery-qa-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_FILE_ICON_THEME_ID,
  mergeFileIconThemePack,
  resolveIconColor,
  type FileIconThemePackV1,
} from "../../packages/protocol/src/fileIconThemes.ts";
import {
  validatePluginPack,
  validatePluginRegistryEntry,
} from "../../packages/protocol/src/extensions.ts";
import { POCKET_PLUGIN_IDS, POCKET_PLUGINS } from "../../plugins/registry.ts";

function readRepo(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function repoExists(relPath: string): boolean {
  return existsSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)));
}

describe("B-300-01: OpenCU (Daily-AC/opencu, MIT) Computer Use plugin contracts & mandatory attribution", () => {
  test("registry, notices, README, protocol, relay, hostd, desktop, and mobile all credit Daily-AC/opencu (MIT)", () => {
    assert.ok(POCKET_PLUGIN_IDS.includes("computer-use"));
    const cuManifest = POCKET_PLUGINS.find((p) => p.id === "computer-use");
    assert.ok(cuManifest, "computer-use manifest must be registered");
    assert.equal(cuManifest.configKey, "plugins.computerUse");
    assert.equal(cuManifest.upstream?.name, "Daily-AC/opencu");
    assert.equal(cuManifest.upstream?.repoUrl, "https://github.com/Daily-AC/opencu");
    assert.equal(cuManifest.upstream?.license, "MIT");

    assert.ok(repoExists("THIRD-PARTY-NOTICES.md"));
    const notices = readRepo("THIRD-PARTY-NOTICES.md");
    assert.match(notices, /https:\/\/github\.com\/Daily-AC\/opencu/);
    assert.match(notices, /MIT License/);
    assert.match(notices, /Copyright \(c\) 2026 OpenCU contributors/);

    for (const rel of [
      "README.md",
      "README.zh-CN.md",
      "plugins/pocket/computer-use/manifest.json",
      "apps/hostd/src/computerUseRuntime.ts",
      "apps/desktop/src/views/settings/PluginsPane.tsx",
      "apps/mobile/src/lib/extensions.ts",
    ]) {
      const src = readRepo(rel);
      assert.match(src, /Daily-AC\/opencu/, `${rel} must attribute Daily-AC/opencu`);
    }
    assert.match(readRepo("apps/hostd/src/hrpSkill.ts"), /OPENCU_UPSTREAM/, "hrpSkill.ts must wire OPENCU_UPSTREAM attribution");
    assert.match(readRepo("apps/mobile/src/app/assistant-config/plugins.tsx"), /OPENCU_UPSTREAM_ATTRIBUTION/, "mobile plugins.tsx must wire OPENCU_UPSTREAM_ATTRIBUTION");

    const relaySrc = readRepo("apps/relay/src/server.ts");
    for (const method of ["cu.act", "cu.takeover", "cu.resume", "cu.stop", "cu.install"]) {
      assert.ok(relaySrc.includes(`"${method}"`), `relay server.ts must declare ${method}`);
    }

    const packRes = validatePluginPack({
      schemaVersion: 1,
      kind: "plugin",
      id: "computer-use",
      name: "Computer Use (OpenCU)",
      nameZh: "跨端桌面操控 (OpenCU)",
      version: "1.0.0",
      author: { name: "Herdr Pocket", url: "https://github.com/Crosery/herdr-pocket-extensions" },
      upstream: {
        name: "Daily-AC/opencu",
        repoUrl: "https://github.com/Daily-AC/opencu",
        license: "MIT",
        copyright: "Copyright (c) 2026 OpenCU contributors",
        version: "0.9.2",
      },
      license: "MIT",
      category: "capability",
      icon: "monitor",
      description: "Cross-platform desktop & Android automation powered by Daily-AC/opencu.",
      descriptionZh: "基于 Daily-AC/opencu 的跨端桌面与 Android 应用操控插件",
      tags: ["computer-use", "opencu"],
      platforms: ["desktop", "h5", "mobile"],
      capability: { pocketPluginId: "computer-use", cli: "herdr-pocket plugin computer-use" },
    });
    assert.equal(packRes.ok, true);

    const badUpstream = validatePluginRegistryEntry({
      kind: "plugin",
      id: "bad-upstream",
      name: "Bad Upstream",
      nameZh: "非法上游",
      version: "1.0.0",
      author: { name: "Test" },
      upstream: { name: "Evil", repoUrl: "http://insecure.example.com", license: "MIT" },
      license: "MIT",
      category: "capability",
      icon: "monitor",
      description: "Rejects non-https upstream URLs.",
      descriptionZh: "拦截非 https 上游地址",
      tags: ["test"],
      platforms: ["desktop"],
      path: "plugins/bad-upstream/plugin.json",
      sha256: "a".repeat(64),
    });
    assert.equal(badUpstream.ok, false);
  });
});

describe("B-300-02: Ego-Browser parity (Google SIDCC cookies, macOS fill, stealth, large fetch/net, startup CDP sync)", () => {
  test("Rust cookie sync preserves SIDCC/__Secure-*PSIDCC for Chromium cdp/cef and Desktop syncs cdp at startup", () => {
    const rustCookies = readRepo("apps/desktop/src-tauri/src/cookies/mod.rs");
    assert.match(rustCookies, /target_skips_tls_bound_cookies/);
    assert.match(rustCookies, /SIDCC/);
    assert.match(rustCookies, /__Secure-1PSIDCC/);
    assert.match(rustCookies, /__Secure-3PSIDCC/);

    const appTsx = readRepo("apps/desktop/src/App.tsx");
    assert.match(appTsx, /target:\s*"cdp"/);

    const cdpSrc = readRepo("apps/hostd/src/portal/cdpBrowser.ts");
    assert.match(cdpSrc, /resolveMacEditCommands/);
    assert.match(cdpSrc, /\["selectAll"\]/);
    assert.doesNotMatch(cdpSrc, /zh-CN,zh;q=0\.9;q=0\.9/);
    assert.match(cdpSrc, /Navigator\.prototype/);

    const engineSrc = readRepo("apps/hostd/src/aiBrowserEngine.ts");
    assert.match(engineSrc, /INTERCEPTED_BY_ELEMENT/);
    assert.match(engineSrc, /only_within_viewport/);
    assert.match(engineSrc, /formatWithOptions/);
  });
});

describe("B-300-03: Upper-right floating PiP (AI Browser + OpenCU) & smooth virtual cursor WITHOUT trail lines", () => {
  test("Floating PiP defaults to non-split floating layout and AiBrowserCursorOverlay has zero SVG trail lines", () => {
    const pipTsx = readRepo("apps/desktop/src/components/AiBrowserFloatingPiP.tsx");
    assert.match(pipTsx, /const isDocked = false;/);
    assert.match(pipTsx, /cu\.takeover/);
    assert.match(pipTsx, /cu\.resume/);
    assert.match(pipTsx, /cu\.stop/);

    const cursorTsx = readRepo("apps/desktop/src/components/AiBrowserCursorOverlay.tsx");
    assert.doesNotMatch(cursorTsx, /aib-ghost-trail/, "SVG trail lines must stay completely removed");
    assert.doesNotMatch(cursorTsx, /aib-ghost-drag-line/, "SVG drag trail lines must stay completely removed");
    assert.match(cursorTsx, /aib-ghost-pointer/);
    assert.match(cursorTsx, /aib-ghost-ripple/);
  });
});

describe("B-300-04: Multi-image chat gallery prevents 2px SVG slivers and folds >8 images cleanly", () => {
  test("ChatTimeline & chat-tools.css use adaptive contact-sheet grid with align-items: flex-start and >8 folding", () => {
    const timelineTsx = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const toolsCss = readRepo("apps/desktop/src/styles/chat-tools.css");
    assert.match(timelineTsx, /prepareInlineImageStripTargets/);
    assert.match(timelineTsx, /chat-img-more/);
    assert.match(toolsCss, /\.chat-img-strip[\s\S]*?align-items:\s*flex-start/);
    assert.match(toolsCss, /\.chat-img-strip\.is-gallery[\s\S]*?display:\s*grid/);
  });
});

describe("B-300-05: File icon theme lightPalette override precedence, CSS security & marketplace QA", () => {
  test("mergeFileIconThemePack clears inherited parent lightPalette when child overrides palette[k]", () => {
    const parent: FileIconThemePackV1 = {
      schemaVersion: 1,
      kind: "icon-theme",
      id: DEFAULT_FILE_ICON_THEME_ID,
      name: "Base",
      nameZh: "基础",
      version: "1.0.0",
      author: { name: "Test" },
      license: "MIT",
      description: "Base icon theme for lightPalette override test.",
      descriptionZh: "用于浅色覆盖测试的基础图标主题",
      tags: ["base"],
      style: "filled",
      folderStyle: "filled",
      preview: {
        style: "filled",
        folderStyle: "filled",
        folder: "#78909C",
        folderSrc: "#2E7D32",
        ts: "#3178C6",
        js: "#F7DF1E",
        py: "#3776AB",
        html: "#E44D26",
        md: "#42A5F5",
        json: "#F59E0B",
      },
      palette: { ts: "#3178C6", js: "#F7DF1E", file: "#94A3B8" },
      lightPalette: { ts: "#111111", js: "#222222" },
      defaultFile: "file",
      defaultFolder: "folder",
      defaultFolderExpanded: "folder-open",
      iconDefinitions: {
        file: { glyph: "file", color: "$file" },
        ts: { glyph: "typescript", color: "$ts" },
        js: { glyph: "javascript", color: "$js" },
      },
    };
    const child: FileIconThemePackV1 = {
      ...parent,
      id: "child-custom-icons",
      extends: DEFAULT_FILE_ICON_THEME_ID,
      palette: { ts: "#FF00AA" },
      lightPalette: undefined,
    };

    const merged = mergeFileIconThemePack(child, (id) => (id === parent.id ? parent : null), parent);
    // Child overrode `palette.ts` without setting `lightPalette.ts` -> must NOT leak parent's `#111111`!
    assert.equal(resolveIconColor("$ts", merged, "light"), "#FF00AA");
    assert.equal(resolveIconColor("$ts", merged, "dark"), "#FF00AA");
    // Child did NOT override `js` -> inherits parent's lightPalette `#222222` in light mode!
    assert.equal(resolveIconColor("$js", merged, "light"), "#222222");

    // Deleted extends parent still merges fallbackBase even if child defines defaultFile
    const orphanChild: FileIconThemePackV1 = {
      ...child,
      id: "orphan-child",
      extends: "deleted-parent-id",
      defaultFile: "file",
      iconDefinitions: { custom: { glyph: "badge", color: "$ts", label: "X" } },
    };
    const mergedOrphan = mergeFileIconThemePack(orphanChild, () => null, parent);
    assert.ok(mergedOrphan.iconDefinitions["js"], "fallbackBase definitions must be included when extends parent is missing");
  });

  test("CSS sanitizer blocks image-set/image/cross-fade in both themes.ts and index.html", () => {
    const themesTs = readRepo("apps/desktop/src/lib/themes.ts");
    const indexHtml = readRepo("apps/desktop/index.html");
    for (const src of [themesTs, indexHtml]) {
      assert.match(src, /image-set/);
      assert.match(src, /cross-fade/);
    }
    const mobileExt = readRepo("apps/mobile/src/lib/extensions.ts");
    assert.match(mobileExt, /isValidThemeRegistryEntry/);
    assert.match(mobileExt, /defaultMode/);

    // Guard against older-host / demo malformed cu.status payloads crashing PluginsPane on `.sessions.length`
    const pluginsPaneSrc = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    assert.match(pluginsPaneSrc, /Array\.isArray\(res\.sessions\)/);
    assert.match(pluginsPaneSrc, /Array\.isArray\(cuStatus\.sessions\)/);
    assert.match(pluginsPaneSrc, /Array\.isArray\(cuDoctor\.checks\)/);
    const mockSrc = readRepo("apps/desktop/src/lib/mock.ts");
    assert.match(mockSrc, /method === "cu\.status"/);
    assert.match(mockSrc, /method === "cu\.doctor"/);
  });
});
