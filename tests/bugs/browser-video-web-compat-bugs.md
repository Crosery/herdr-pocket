# Browser HTML5 Video Playback (H.264/HEVC/AAC/MSE) & Real Website Compatibility Bug Ledger

Executable failing-first TDD specification for eliminating HTML5 video playback failures (`您当前的浏览器不支持 HTML5 播放器`) and headless/anti-bot compatibility regressions across Herdr Pocket's `hostd` CDP browser pool, Desktop `AiBrowserTabPane`, pure media-compatibility routing module, and macOS native `WKWebView` panel setup.

## Root Cause Summary (Verified Live)

1. **Codec-less stock CEF 158 vs Full-Codec System Chromium / OS WebView (`B-BVC-01`)**:
   - Stock Spotify `CEF 158` (`herdr-pocket-cef 0.1.1`) ships with `proprietary_codecs=false` (zero H.264, zero HEVC, zero AAC, zero HLS/MSE proprietary profiles), causing Bilibili and mainstream video platforms to fail with `您当前的浏览器不支持 HTML5 播放器`.
   - System Google Chrome, Microsoft Edge, Brave Browser, Arc, and OS Native WebView (`WKWebView` / `WebView2`) provide full H.264 + HEVC + AAC + VP9 + AV1 + MSE playback.
   - `apps/hostd/src/portal/cdpBrowser.ts` currently unconditionally attaches codec-less CEF ahead of full-codec System Chrome/Edge in `CdpBrowserPool.ensureSharedBrowser()` and lacks a codec capability classifier, full-codec Chromium locator, and codec-aware backend selector.
2. **HeadlessChrome Fingerprinting, Missing `Sec-CH-UA` Client Hints & Hardcoded `--mute-audio` (`B-BVC-02`)**:
   - `apps/hostd/src/portal/cdpBrowser.ts` launches `--headless=new` without stripping `HeadlessChrome` from `--user-agent`, without sending `Emulation.setUserAgentOverride` (`userAgent` + `userAgentMetadata` + `acceptLanguage`) before `Page.navigate`, without `--autoplay-policy=no-user-gesture-required` / `--lang=zh-CN`, and with hardcoded `--mute-audio`.
3. **Missing Desktop Media Compatibility Policy (`B-BVC-03`) & `AiBrowserTabPane.tsx` Codec-Aware Routing (`B-BVC-04`)**:
   - `apps/desktop/src/components/AiBrowserTabPane.tsx` auto-creates standalone codec-less CEF tabs bypassing full-codec `hostd` System Chrome and provides no automatic HTML5-unsupported player detection or inline 1-click Native 60fps OS WebView recovery path.
4. **macOS Native `WKWebView` Media & HTML5 Fullscreen Hardening (`B-BVC-05`)**:
   - `apps/desktop/src-tauri/src/browser.rs` does not configure `WKPreferences::setElementFullscreenEnabled(true)`, `WKWebViewConfiguration::setAllowsAirPlayForMediaPlayback(true)`, or `WKWebViewConfiguration::setMediaTypesRequiringUserActionForPlayback` when opening a native panel.
5. **20-Site Mainstream Compatibility Contract (`B-BVC-06`)**:
   - No automated compatibility catalog verifies that >= 90% of mainstream websites and 100% of video/media platforms resolve to a full-codec engine (`proprietaryCodecs: true`) with clean non-`HeadlessChrome` User-Agent and valid `Sec-CH-UA` Client Hints metadata.

## Reproduction Commands

Run directly from the repository root (zero external loader flags required):

```sh
node --test tests/bugs/browser-video-web-compat-bugs.test.ts
node --test apps/hostd/test/cdp-media-compat.test.ts
pnpm --dir apps/desktop exec node --test test/browserMediaCompat.test.ts
```

Or via package and PR verification gates:

```sh
pnpm --filter @herdr-pocket/hostd test
pnpm --dir apps/desktop test
pnpm verify:pr
```

## Summary

| Bug ID | Severity | Target Files | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `B-BVC-01` | Critical | `apps/hostd/src/portal/cdpBrowser.ts` | `B-BVC-01a` .. `B-BVC-01d` (repo + hostd suites) | Verified Failing |
| `B-BVC-02` | Critical | `apps/hostd/src/portal/cdpBrowser.ts` | `B-BVC-02a` .. `B-BVC-02d` (repo + hostd runtime mock-CDP) | Verified Failing |
| `B-BVC-03` | High | `apps/desktop/src/lib/browserMediaCompat.ts` (new) | `B-BVC-03a` .. `B-BVC-03c` (repo + desktop suites) | Verified Failing |
| `B-BVC-04` | High | `apps/desktop/src/components/AiBrowserTabPane.tsx` | `B-BVC-04` / `B-BVC-04a` (repo + desktop suites) | Verified Failing |
| `B-BVC-05` | High | `apps/desktop/src-tauri/src/browser.rs` | `B-BVC-05` (repo suite) | Verified Failing |
| `B-BVC-06` | High | `apps/hostd/src/portal/cdpBrowser.ts`; `apps/desktop/src/lib/browserMediaCompat.ts` | `B-BVC-06` (repo 20-site matrix + desktop 20-site routing) | Verified Failing |

---

## Pinned Shared Contracts

### 1. Hostd Codec Classification, Discovery, Backend Selection & Clean UA (`apps/hostd/src/portal/cdpBrowser.ts`)

```ts
export interface BrowserMediaCapabilities {
  proprietaryCodecs: boolean;
  h264: boolean;
  aac: boolean;
  hevc: boolean;
  vp9: boolean;
  av1: boolean;
  engine: "system-chromium" | "cef" | "headless-shell" | "chromium" | "unknown";
}

export type BrowserMediaTargetInput =
  | string
  | {
      bin?: string | null;
      engine?: string | null;
      cefVersion?: string;
      proprietaryCodecs?: boolean;
    }
  | null
  | undefined;

export function classifyBrowserMediaCapabilities(
  binOrEngine: BrowserMediaTargetInput,
): BrowserMediaCapabilities;
```

Classification rules:
- Google Chrome, Microsoft Edge, Brave Browser, Arc (macOS `.app`, Windows `.exe`, Linux system binaries):
  `{ proprietaryCodecs: true, h264: true, aac: true, hevc: true, vp9: true, av1: true, engine: "system-chromium" }`.
- `herdr-pocket-cef` without `proprietaryCodecs: true`:
  `{ proprietaryCodecs: false, h264: false, aac: false, hevc: false, vp9: true, av1: true, engine: "cef" }`.
- `herdr-pocket-cef` with `{ proprietaryCodecs: true }`:
  `{ proprietaryCodecs: true, h264: true, aac: true, hevc: true, vp9: true, av1: true, engine: "cef" }`.
- `chrome-headless-shell` / `headless_shell`:
  `{ proprietaryCodecs: false, h264: false, aac: false, hevc: false, vp9: true, av1: true, engine: "headless-shell" }`.

Full-codec Chromium discovery & codec-aware backend selection:

```ts
export async function findFullCodecChromiumBinary(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): Promise<string | null>;

export type CdpBrowserEnginePreference = "auto" | "system" | "cef";

export type SelectedCdpBrowserBackend =
  | { kind: "system"; bin: string }
  | { kind: "cef"; endpoint: RunningCefEndpoint & { proprietaryCodecs?: boolean } }
  | { kind: "fallback"; bin: string }
  | null;

export function selectCdpBrowserBackend(input: {
  explicitChromeBin?: string | null;
  enginePreference?: CdpBrowserEnginePreference | string | null;
  cefEndpoint?: (RunningCefEndpoint & { proprietaryCodecs?: boolean }) | null;
  fullCodecSystemBin?: string | null;
  fallbackChromiumBin?: string | null;
}): SelectedCdpBrowserBackend;
```

Selection rules:
- Non-empty `explicitChromeBin` -> `{ kind: "system", bin: explicitChromeBin }`.
- `enginePreference === "cef"` and `cefEndpoint` exists -> `{ kind: "cef", endpoint: cefEndpoint }`.
- Default / `"auto"`:
  - If `cefEndpoint?.proprietaryCodecs === true` -> `{ kind: "cef", endpoint: cefEndpoint }`.
  - Else if `fullCodecSystemBin` exists -> `{ kind: "system", bin: fullCodecSystemBin }`.
  - Else if `cefEndpoint` exists -> `{ kind: "cef", endpoint: cefEndpoint }`.
  - Else if `fallbackChromiumBin` exists -> `{ kind: "fallback", bin: fallbackChromiumBin }`.
  - Else -> `null`.
- `CdpBrowserPool.ensureSharedBrowser()` MUST call `selectCdpBrowserBackend` (and `findFullCodecChromiumBinary`), never blindly attaching codec-less CEF ahead of full-codec System Chrome.

Clean User-Agent, `Sec-CH-UA` Client Hints & launch args:

```ts
export function buildCleanChromiumUserAgent(
  rawUa?: string | null,
  platform?: NodeJS.Platform,
): string;

export interface ChromiumClientHintsMetadata {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: "";
  mobile: false;
  bitness: "64";
  wow64: false;
}

export function buildChromiumClientHintsMetadata(
  cleanUa: string,
  platform?: NodeJS.Platform,
): ChromiumClientHintsMetadata;

export function buildChromiumLaunchArgs(opts: {
  isHeadlessShell: boolean;
  runtimeDir: string;
  viewportW: number;
  viewportH: number;
  needsNoSandbox: boolean;
  userAgent: string;
  headed?: boolean;
  muteAudio?: boolean;
}): string[];
```

Clean UA & CDP override rules:
- `buildCleanChromiumUserAgent` replaces `HeadlessChrome/` -> `Chrome/`, strips `Headless/`, falls back to a modern desktop Chrome UA matching `platform` (`darwin`/`win32`/`linux`) when `rawUa` is empty/undefined, and guarantees zero `/headless/i` substring.
- `buildChromiumClientHintsMetadata` populates `brands` and `fullVersionList` with `Google Chrome` and `Chromium` matching the Chrome major/full version in `cleanUa`, with zero `/headless/i` brand, `model: ""`, `mobile: false`, `bitness: "64"`, `wow64: false`, and platform `"macOS"` / `"Windows"` / `"Linux"`.
- `buildChromiumLaunchArgs` includes clean `--user-agent=...` (zero `Headless`), `--autoplay-policy=no-user-gesture-required`, `--lang=zh-CN`, and omits `--mute-audio` when `headed: true` or `muteAudio: false`.
- `CdpSession.connect()` invokes `Emulation.setUserAgentOverride` with `{ userAgent, userAgentMetadata, acceptLanguage }` strictly BEFORE `Page.navigate`.

### 2. Pure Desktop Media Compatibility Module (`apps/desktop/src/lib/browserMediaCompat.ts`, NEW)

Zero-dependency pure TypeScript module importable directly from Node tests and React components:

```ts
export type LocalAiBrowserMode =
  | "cef"
  | "hostd-cdp"
  | "native-webview-recommended";

export function isProprietaryMediaUrl(url: string | null | undefined): boolean;

export function detectUnsupportedHtml5PlayerText(
  text: string | null | undefined,
): boolean;

export function selectLocalAiBrowserMode(input: {
  cefReady: boolean;
  cefProprietaryCodecs?: boolean;
  hostdEnabled: boolean;
  hasHostdSession?: boolean;
  url?: string;
}): LocalAiBrowserMode;
```

Rules:
- `isProprietaryMediaUrl`: returns `true` for Bilibili (`bilibili.com`, `b23.tv`), Douyin (`douyin.com`), Xiaohongshu (`xiaohongshu.com`), Weibo (`weibo.com`), Tencent Video (`v.qq.com`), iQIYI (`iqiyi.com`), Youku (`youku.com`), X/Twitter (`x.com`, `twitter.com`), Twitch (`twitch.tv`), Vimeo (`vimeo.com`), and direct `.mp4` / `.m3u8` / `.mov` URLs (ignoring query/fragment); returns `false` for plain doc sites (`github.com`, `developer.mozilla.org`, `example.com`, `about:blank`, non-matching host lookalikes).
- `detectUnsupportedHtml5PlayerText`: returns `true` for `"您当前的浏览器不支持 HTML5 播放器 请更换浏览器再试试哦~"`, `"当前浏览器不支持HTML5"`, `"does not support HTML5"`, `"video format or MIME type is not supported"`, `"MEDIA_ERR_SRC_NOT_SUPPORTED"`; returns `false` for normal video page copy or empty input.
- `selectLocalAiBrowserMode`:
  - `cefReady && cefProprietaryCodecs === true` -> `"cef"`.
  - `cefReady && !cefProprietaryCodecs && (hostdEnabled || hasHostdSession)` -> `"hostd-cdp"`.
  - `cefReady && !cefProprietaryCodecs && !hostdEnabled && !hasHostdSession && isProprietaryMediaUrl(url)` -> `"native-webview-recommended"`.
  - `cefReady && !cefProprietaryCodecs && !hostdEnabled && !hasHostdSession && !isProprietaryMediaUrl(url)` -> `"cef"`.
  - `!cefReady && (hostdEnabled || hasHostdSession)` -> `"hostd-cdp"`.

### 3. `AiBrowserTabPane.tsx` Routing & 1-Click Native 60fps Recovery (`B-BVC-04`)

- Imports and calls `selectLocalAiBrowserMode`, `isProprietaryMediaUrl`, and `detectUnsupportedHtml5PlayerText` from `../lib/browserMediaCompat`.
- Routes local navigation through `hostd` `browser.act` (`runAct`) when `selectLocalAiBrowserMode(...) === "hostd-cdp"` instead of creating a standalone codec-less CEF tab.
- Detects proprietary media URLs and unsupported HTML5 player text when CEF is active, surfacing an inline 1-click Native 60fps OS WebView recovery action (`PocketButton` calling `createUserBrowserSpace` + `openNativeBrowserSpaceTab`), with zero emojis and Pocket UI primitives.

### 4. macOS Native `WKWebView` Media & Fullscreen Hardening (`apps/desktop/src-tauri/src/browser.rs`, `B-BVC-05`)

When opening a native browser panel on macOS (`fn open`), configure the `WKWebView`:
- `WKPreferences::setElementFullscreenEnabled(true)`
- `WKWebViewConfiguration::setAllowsAirPlayForMediaPlayback(true)`
- `WKWebViewConfiguration::setMediaTypesRequiringUserActionForPlayback(WKAudiovisualMediaTypes::None)` (allowing HTML5 video playback without artificial WebView gesture blocks)

---

## Detailed Defect Ledger

### B-BVC-01 (Critical): Stock codec-less CEF 158 attached ahead of full-codec System Chrome/Edge/Brave
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts` (`CdpBrowserPool.ensureSharedBrowser`, `CdpBrowserPool.open`)
- **Expected**: `classifyBrowserMediaCapabilities`, `findFullCodecChromiumBinary`, and `selectCdpBrowserBackend` classify engine codec support and select full-codec System Chrome/Edge/Brave when `"auto"` mode sees codec-less CEF (`proprietaryCodecs !== true`), while preserving `"cef"` explicit preference, fallback when no system browser exists, and full-codec CEF opt-in.
- **Actual**: `ensureSharedBrowser()` unconditionally attaches `discoverRunningCefCdpEndpoint()` before probing system Chromium binaries, breaking H.264/HEVC/AAC HTML5 playback on Bilibili and mainstream video sites.

### B-BVC-02 (Critical): `HeadlessChrome` UA leak, missing `Sec-CH-UA` Client Hints, and hardcoded `--mute-audio`
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts` (`CdpSession.connect`, `CdpBrowserPool.ensureSharedBrowser`)
- **Expected**: `buildCleanChromiumUserAgent`, `buildChromiumClientHintsMetadata`, and `buildChromiumLaunchArgs` strip all `Headless` tokens, add `--autoplay-policy=no-user-gesture-required` and `--lang=zh-CN`, omit `--mute-audio` when `headed: true` or `muteAudio: false`, and `CdpSession.connect()` sends `Emulation.setUserAgentOverride` (`userAgent`, `userAgentMetadata`, `acceptLanguage`) strictly before `Page.navigate`.
- **Actual**: Launches `--headless=new` with hardcoded `--mute-audio`, no `--user-agent`, no `--autoplay-policy`, no `--lang`, and no `Emulation.setUserAgentOverride` in `CdpSession.connect()`.

### B-BVC-03 (High): Missing desktop pure media-compatibility policy module
- **Location**: `apps/desktop/src/lib/browserMediaCompat.ts` (missing)
- **Expected**: Pure module exports `isProprietaryMediaUrl`, `detectUnsupportedHtml5PlayerText`, and `selectLocalAiBrowserMode` with deterministic routing away from codec-less CEF.
- **Actual**: Module does not exist.

### B-BVC-04 (High): `AiBrowserTabPane.tsx` traps local navigation in codec-less CEF with no inline HTML5 recovery
- **Location**: `apps/desktop/src/components/AiBrowserTabPane.tsx` (`navigateToUrl`, stage UI)
- **Expected**: Consults `selectLocalAiBrowserMode` to route via `hostd` `browser.act` when full-codec `hostd` Chrome is available, monitors active CEF pages with `isProprietaryMediaUrl` + `detectUnsupportedHtml5PlayerText`, and renders a 1-click `PocketButton` recovery banner opening Native 60fps OS WebView (`createUserBrowserSpace` + `openNativeBrowserSpaceTab`).
- **Actual**: `navigateToUrl` unconditionally opens standalone codec-less CEF whenever `cefReady && cefStatus?.nativeSurfaceSupported && (cefTab || !isAiAssociated)`, and offers no HTML5-unsupported detection or inline 1-click native recovery banner.

### B-BVC-05 (High): macOS Native `WKWebView` lacks HTML5 fullscreen & media playback hardening
- **Location**: `apps/desktop/src-tauri/src/browser.rs` (`open`)
- **Expected**: Configures `setElementFullscreenEnabled(true)`, `setAllowsAirPlayForMediaPlayback(true)`, and `setMediaTypesRequiringUserActionForPlayback` on macOS `WKWebView` during panel open.
- **Actual**: None of these macOS WebKit media/fullscreen properties are configured.

### B-BVC-06 (High): 20-Site Mainstream Compatibility Matrix Contract
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts`; `apps/desktop/src/lib/browserMediaCompat.ts`
- **Catalog (20 public mainstream sites)**:
  1. Bilibili Video (`https://www.bilibili.com/video/BV1GJ411x7h7`) — Proprietary Media
  2. Bilibili Home (`https://www.bilibili.com/`) — Proprietary Media
  3. Douyin (`https://www.douyin.com/`) — Proprietary Media
  4. Xiaohongshu (`https://www.xiaohongshu.com/explore`) — Proprietary Media
  5. Weibo (`https://weibo.com/`) — Proprietary Media
  6. W3Schools MP4 (`https://www.w3schools.com/html/mov_bbb.mp4`) — Proprietary Media
  7. GitHub (`https://github.com/`) — Web
  8. MDN (`https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API`) — Web
  9. Wikipedia (`https://en.wikipedia.org/wiki/HTML5_video`) — Web
  10. Baidu (`https://www.baidu.com/`) — Web
  11. Bing (`https://www.bing.com/`) — Web
  12. Juejin (`https://juejin.cn/`) — Web
  13. Zhihu (`https://www.zhihu.com/`) — Web
  14. Cloudflare Docs (`https://developers.cloudflare.com/`) — Web
  15. React Docs (`https://react.dev/`) — Web
  16. CSDN (`https://www.csdn.net/`) — Web
  17. Apple CN (`https://www.apple.com.cn/`) — Web
  18. NPM (`https://www.npmjs.com/`) — Web
  19. V2EX (`https://www.v2ex.com/`) — Web
  20. YouTube (`https://www.youtube.com/watch?v=dQw4w9WgXcQ`) — Video
- **Expected**: >= 90% of all 20 sites and 100% of video/media sites resolve to a full-codec engine (`proprietaryCodecs: true`, `h264: true`, `aac: true`, `hevc: true`, `vp9: true`, `av1: true`) with clean non-`HeadlessChrome` UA and valid `Sec-CH-UA` metadata.
- **Actual**: Missing codec-aware engine selection, clean UA, Client Hints metadata, and desktop compatibility policy.

---

## Existing Protected Test Compatibility Notes

All fixes satisfying this ledger MUST preserve existing protected tests:

- `apps/hostd/test/browserPlugin.test.ts`: Keep `discoverRunningCefCdpEndpoint`, `pickOwnCefTab`, and `ensureSharedCefTabTarget` intact and functioning when CEF is selected.
- `tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts` (`BUG-AIB-STAGE-002`): Keep `cefEngineStatus` / `cefEngineStart` in `apps/desktop/src/components/BrowserSpacesHub.tsx` and keep `apps/desktop/src/components/AiBrowserTabPane.tsx` free of `cefTab || (!isAiAssociated && !portalItem)`.
- `apps/desktop/test/portalAndToolUpdates.test.ts` & `docs/design/ui-component-rules.md`: Zero emojis in desktop UI or tests; use Pocket UI primitives (`PocketButton`, etc.) instead of native OS dialogs/selects.
