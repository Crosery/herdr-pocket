/**
 * Failing-First Desktop Unit & Wiring Suite for HTML5 Video Playback Compatibility
 * (`B-BVC-03`, `B-BVC-04`, `B-BVC-06`).
 *
 * Tests:
 *   1. Pure media-compatibility helper `apps/desktop/src/lib/browserMediaCompat.ts`:
 *      - `isProprietaryMediaUrl`
 *      - `detectUnsupportedHtml5PlayerText`
 *      - `selectLocalAiBrowserMode`
 *   2. 20-site mainstream website & video compatibility routing contract.
 *   3. `AiBrowserTabPane.tsx` wiring (full-codec hostd routing, 1-click Native 60fps
 *      OS WebView recovery using Pocket UI primitives, zero emojis, and preservation
 *      of `BUG-AIB-STAGE-002` protected contracts).
 *
 * Run standalone or via desktop test suite:
 *   pnpm --dir apps/desktop exec node --test test/browserMediaCompat.test.ts
 *   pnpm --dir apps/desktop test
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const DESKTOP_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const MEDIA_COMPAT_PATH = path.resolve(DESKTOP_ROOT, "src/lib/browserMediaCompat.ts");
const AIB_PANE_PATH = path.resolve(DESKTOP_ROOT, "src/components/AiBrowserTabPane.tsx");
const HUB_PATH = path.resolve(DESKTOP_ROOT, "src/components/BrowserSpacesHub.tsx");
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

type LocalAiBrowserMode = "cef" | "hostd-cdp" | "native-webview-recommended";

interface BrowserMediaCompatModule {
  isProprietaryMediaUrl?: (url: string | null | undefined) => boolean;
  detectUnsupportedHtml5PlayerText?: (text: string | null | undefined) => boolean;
  selectLocalAiBrowserMode?: (input: {
    cefReady: boolean;
    cefProprietaryCodecs?: boolean;
    hostdEnabled: boolean;
    hasHostdSession?: boolean;
    url?: string;
  }) => LocalAiBrowserMode;
}

async function loadBrowserMediaCompat(): Promise<BrowserMediaCompatModule> {
  assert.ok(
    existsSync(MEDIA_COMPAT_PATH),
    "Expected pure media compatibility module apps/desktop/src/lib/browserMediaCompat.ts to exist",
  );
  return (await import(pathToFileURL(MEDIA_COMPAT_PATH).href)) as BrowserMediaCompatModule;
}

interface DesktopCompatSite {
  name: string;
  url: string;
  category: "media" | "video" | "web";
  expectProprietaryMedia?: boolean;
}

const MAINSTREAM_20_SITES: readonly DesktopCompatSite[] = [
  { name: "Bilibili Video", url: "https://www.bilibili.com/video/BV1GJ411x7h7", category: "media", expectProprietaryMedia: true },
  { name: "Bilibili Home", url: "https://www.bilibili.com/", category: "media", expectProprietaryMedia: true },
  { name: "Douyin", url: "https://www.douyin.com/", category: "media", expectProprietaryMedia: true },
  { name: "Xiaohongshu", url: "https://www.xiaohongshu.com/explore", category: "media", expectProprietaryMedia: true },
  { name: "Weibo", url: "https://weibo.com/", category: "media", expectProprietaryMedia: true },
  { name: "W3Schools MP4", url: "https://www.w3schools.com/html/mov_bbb.mp4", category: "media", expectProprietaryMedia: true },
  { name: "GitHub", url: "https://github.com/", category: "web", expectProprietaryMedia: false },
  { name: "MDN", url: "https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API", category: "web", expectProprietaryMedia: false },
  { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/HTML5_video", category: "web", expectProprietaryMedia: false },
  { name: "Baidu", url: "https://www.baidu.com/", category: "web", expectProprietaryMedia: false },
  { name: "Bing", url: "https://www.bing.com/", category: "web", expectProprietaryMedia: false },
  { name: "Juejin", url: "https://juejin.cn/", category: "web", expectProprietaryMedia: false },
  { name: "Zhihu", url: "https://www.zhihu.com/", category: "web", expectProprietaryMedia: false },
  { name: "Cloudflare Docs", url: "https://developers.cloudflare.com/", category: "web", expectProprietaryMedia: false },
  { name: "React Docs", url: "https://react.dev/", category: "web", expectProprietaryMedia: false },
  { name: "CSDN", url: "https://www.csdn.net/", category: "web", expectProprietaryMedia: false },
  { name: "Apple CN", url: "https://www.apple.com.cn/", category: "web", expectProprietaryMedia: false },
  { name: "NPM", url: "https://www.npmjs.com/", category: "web", expectProprietaryMedia: false },
  { name: "V2EX", url: "https://www.v2ex.com/", category: "web", expectProprietaryMedia: false },
  { name: "YouTube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", category: "video" },
];

describe("browserMediaCompat pure helpers (B-BVC-03)", () => {
  test("isProprietaryMediaUrl matches mainstream H.264/HEVC/AAC/HLS platforms and direct video URLs while rejecting plain docs", async () => {
    const mod = await loadBrowserMediaCompat();
    assert.equal(
      typeof mod.isProprietaryMediaUrl,
      "function",
      "browserMediaCompat.ts must export isProprietaryMediaUrl()",
    );
    const isMedia = mod.isProprietaryMediaUrl!;

    const positiveCases = [
      "https://bilibili.com/",
      "https://www.bilibili.com/video/BV1GJ411x7h7",
      "https://live.bilibili.com/1",
      "https://b23.tv/sample123",
      "https://douyin.com/",
      "https://www.douyin.com/video/7000000000000000000",
      "https://xiaohongshu.com/explore",
      "https://www.xiaohongshu.com/discovery/item/sample",
      "https://weibo.com/",
      "https://video.weibo.com/show?fid=1034:4900000000000000",
      "https://v.qq.com/x/cover/mzc00200sample.html",
      "https://www.iqiyi.com/v_sample.html",
      "https://iqiyi.com/",
      "https://youku.com/",
      "https://v.youku.com/v_show/id_sample.html",
      "https://x.com/user/status/123456",
      "https://twitter.com/user/status/123456",
      "https://twitch.tv/directory",
      "https://www.twitch.tv/videos/123456",
      "https://vimeo.com/76979871",
      "https://player.vimeo.com/video/76979871",
      "https://www.w3schools.com/html/mov_bbb.mp4",
      "https://cdn.example.com/streams/live.m3u8?exp=12345",
      "https://media.example.com/clips/preview.MOV#t=12",
    ];
    for (const url of positiveCases) {
      assert.equal(isMedia(url), true, `Expected isProprietaryMediaUrl(${url}) === true`);
    }

    const negativeCases = [
      "https://github.com/herdr/herdr-pocket",
      "https://developer.mozilla.org/en-US/docs/Web/HTML/Element/video",
      "https://example.com/",
      "https://example.com/articles/mp4-codecs",
      "https://notbilibili.com/watch",
      "https://myweibo.com/feed",
      "about:blank",
      "javascript:alert(1)",
      "not-a-valid-url",
      "",
      null,
      undefined,
    ];
    for (const url of negativeCases) {
      assert.equal(isMedia(url), false, `Expected isProprietaryMediaUrl(${String(url)}) === false`);
    }
  });

  test("detectUnsupportedHtml5PlayerText detects Bilibili Chinese and standard English HTML5 playback failure messages", async () => {
    const mod = await loadBrowserMediaCompat();
    assert.equal(
      typeof mod.detectUnsupportedHtml5PlayerText,
      "function",
      "browserMediaCompat.ts must export detectUnsupportedHtml5PlayerText()",
    );
    const detect = mod.detectUnsupportedHtml5PlayerText!;

    const failureTexts = [
      "您当前的浏览器不支持 HTML5 播放器 请更换浏览器再试试哦~",
      "提示：当前浏览器不支持HTML5，请升级或更换浏览器",
      "Your browser does not support HTML5 video.",
      "This browser does not support HTML5 playback.",
      "Error: video format or MIME type is not supported",
      "No video with supported format and MIME type found.",
      "MEDIA_ERR_SRC_NOT_SUPPORTED",
    ];
    for (const text of failureTexts) {
      assert.equal(detect(text), true, `Expected detectUnsupportedHtml5PlayerText(${JSON.stringify(text)}) === true`);
    }

    const healthyTexts = [
      "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili 正在播放 1080P 高码率",
      "HTML5 播放器设置 · 倍速 · 清晰度 · 弹幕开关",
      "Learn about HTML5 video elements on MDN",
      "",
      "   ",
      null,
      undefined,
    ];
    for (const text of healthyTexts) {
      assert.equal(detect(text), false, `Expected detectUnsupportedHtml5PlayerText(${JSON.stringify(text)}) === false`);
    }
  });

  test("selectLocalAiBrowserMode prefers full-codec hostd-cdp or native-webview-recommended over codec-less CEF", async () => {
    const mod = await loadBrowserMediaCompat();
    assert.equal(
      typeof mod.selectLocalAiBrowserMode,
      "function",
      "browserMediaCompat.ts must export selectLocalAiBrowserMode()",
    );
    const selectMode = mod.selectLocalAiBrowserMode!;

    // 1. Codec-less CEF + hostdEnabled=true -> hostd-cdp (full-codec System Chrome).
    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: true,
        hasHostdSession: false,
        url: "https://www.bilibili.com/video/BV1GJ411x7h7",
      }),
      "hostd-cdp",
    );

    // 2. Codec-less CEF + active hostd session -> hostd-cdp.
    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: false,
        hasHostdSession: true,
        url: "https://github.com/",
      }),
      "hostd-cdp",
    );

    // 3. Codec-less CEF + hostd disabled + media URL -> native-webview-recommended.
    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: false,
        hasHostdSession: false,
        url: "https://www.douyin.com/",
      }),
      "native-webview-recommended",
    );

    // 4. Codec-less CEF + hostd disabled + plain doc URL -> cef remains usable.
    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: false,
        hasHostdSession: false,
        url: "https://developer.mozilla.org/en-US/docs/Web/HTML",
      }),
      "cef",
    );

    // 5. Full-codec CEF (proprietaryCodecs=true) -> allows cef directly.
    assert.equal(
      selectMode({
        cefReady: true,
        cefProprietaryCodecs: true,
        hostdEnabled: true,
        hasHostdSession: false,
        url: "https://www.bilibili.com/video/BV1GJ411x7h7",
      }),
      "cef",
    );

    // 6. CEF not ready + hostdEnabled=true -> hostd-cdp.
    assert.equal(
      selectMode({
        cefReady: false,
        cefProprietaryCodecs: false,
        hostdEnabled: true,
        hasHostdSession: false,
        url: "https://www.bilibili.com/",
      }),
      "hostd-cdp",
    );
  });
});

describe("20-site mainstream website & media compatibility matrix (B-BVC-06)", () => {
  test("all 20 mainstream sites avoid codec-less CEF trap (>= 90% overall, 100% media sites)", async () => {
    assert.equal(MAINSTREAM_20_SITES.length, 20);
    const mod = await loadBrowserMediaCompat();
    assert.equal(typeof mod.isProprietaryMediaUrl, "function");
    assert.equal(typeof mod.selectLocalAiBrowserMode, "function");

    let routedCleanlyWithHostd = 0;
    let mediaTotal = 0;
    let mediaRecommendedNativeWithoutHostd = 0;

    for (const site of MAINSTREAM_20_SITES) {
      if (site.expectProprietaryMedia !== undefined) {
        assert.equal(
          mod.isProprietaryMediaUrl!(site.url),
          site.expectProprietaryMedia,
          `${site.name} (${site.url}) proprietary-media classification mismatch`,
        );
      }

      const modeWithHostd = mod.selectLocalAiBrowserMode!({
        cefReady: true,
        cefProprietaryCodecs: false,
        hostdEnabled: true,
        hasHostdSession: false,
        url: site.url,
      });
      if (modeWithHostd === "hostd-cdp") {
        routedCleanlyWithHostd += 1;
      }

      if (site.category === "media") {
        mediaTotal += 1;
        const modeWithoutHostd = mod.selectLocalAiBrowserMode!({
          cefReady: true,
          cefProprietaryCodecs: false,
          hostdEnabled: false,
          hasHostdSession: false,
          url: site.url,
        });
        if (modeWithoutHostd === "native-webview-recommended") {
          mediaRecommendedNativeWithoutHostd += 1;
        }
      }
    }

    assert.ok(
      routedCleanlyWithHostd / MAINSTREAM_20_SITES.length >= 0.9,
      `Expected >= 90% of 20 sites routed to hostd-cdp when CEF lacks proprietary codecs, got ${routedCleanlyWithHostd}/20`,
    );
    assert.equal(
      mediaRecommendedNativeWithoutHostd,
      mediaTotal,
      `Expected 100% of proprietary media sites (${mediaTotal}) to recommend Native 60fps WebView when hostd is unavailable, got ${mediaRecommendedNativeWithoutHostd}/${mediaTotal}`,
    );
  });
});

describe("AiBrowserTabPane.tsx full-codec routing & 1-click Native 60fps recovery wiring (B-BVC-04)", () => {
  test("AiBrowserTabPane imports & uses browserMediaCompat, wires 1-click Native 60fps recovery, and preserves protected contracts", () => {
    const aibSrc = readFileSync(AIB_PANE_PATH, "utf8");
    const hubSrc = readFileSync(HUB_PATH, "utf8");

    assert.match(
      aibSrc,
      /from\s+["']\.\.\/lib\/browserMediaCompat["']/,
      "AiBrowserTabPane.tsx must import browserMediaCompat helpers",
    );
    assert.match(
      aibSrc,
      /\bselectLocalAiBrowserMode\s*\(/,
      "AiBrowserTabPane.tsx must route local navigation with selectLocalAiBrowserMode()",
    );
    assert.match(
      aibSrc,
      /\bisProprietaryMediaUrl\s*\(/,
      "AiBrowserTabPane.tsx must check isProprietaryMediaUrl() for codec-less CEF video recovery",
    );
    assert.match(
      aibSrc,
      /\bdetectUnsupportedHtml5PlayerText\s*\(/,
      "AiBrowserTabPane.tsx must check detectUnsupportedHtml5PlayerText() for HTML5 player failures",
    );
    assert.match(
      aibSrc,
      /<PocketButton\b[\s\S]{0,600}?(?:原生|60fps|WebView|HTML5|视频)[\s\S]{0,200}?<\/PocketButton>/,
      "AiBrowserTabPane.tsx must expose an inline 1-click PocketButton recovery action to open Native 60fps OS WebView",
    );
    assert.match(
      aibSrc,
      /\bopenNativeBrowserSpaceTab\s*\(/,
      "AiBrowserTabPane.tsx must open Native 60fps OS WebView via openNativeBrowserSpaceTab()",
    );
    assert.match(
      aibSrc,
      /\bcreateUserBrowserSpace\s*\(/,
      "AiBrowserTabPane.tsx must create a native browser space via createUserBrowserSpace()",
    );
    assert.equal(EMOJI_RE.test(aibSrc), false, "AiBrowserTabPane.tsx must contain zero emojis");

    // Preserve BUG-AIB-STAGE-002 protected-test contracts.
    assert.match(
      hubSrc,
      /\bcefEngineStatus\b[\s\S]{0,600}\bcefEngineStart\b|\bensureLocalCefRunning\b/,
      "BrowserSpacesHub.tsx must retain cefEngineStatus / cefEngineStart (BUG-AIB-STAGE-002)",
    );
    assert.equal(
      /cefTab\s*\|\|\s*\(\s*!isAiAssociated\s*&&\s*!portalItem\s*\)/.test(aibSrc),
      false,
      "AiBrowserTabPane.tsx must NOT reintroduce cefTab || (!isAiAssociated && !portalItem) (BUG-AIB-STAGE-002)",
    );
  });
});
