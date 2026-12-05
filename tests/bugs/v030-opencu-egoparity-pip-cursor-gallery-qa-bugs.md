# v0.3.0 Permanent Regression Ledger — OpenCU Computer Use, Ego-Browser Parity, Floating PiP & Smooth Cursor, Chat Multi-Image Gallery, and Marketplace/Settings QA

## Scope

Cross-package permanent regression tests protecting all `v0.3.0` additions and QA fixes:

- **B-300-01 (`Daily-AC/opencu` Computer Use Plugin & Attribution)**:
  - Protocol contracts (`PocketPluginId`, `PluginIconName`, `PortalComputerUseState`, `plugins.computerUse`, `cu.*` RPCs, `ExtensionUpstreamAttribution`), Relay `MUTATING`/`SLOW_RPC_MS`, `plugins/pocket/computer-use`, `THIRD-PARTY-NOTICES.md`, `README*.md`, `hostd` runtime/engine/bridge/CLI/MCP/skill, and Desktop/Mobile `Daily-AC/opencu` (MIT, `https://github.com/Daily-AC/opencu`) attribution.
- **B-300-02 (Ego-Browser Parity & Google Auth + Windows CI Perf Hotpaths)**:
  - `cookies/mod.rs` preserves Google `SIDCC` / `__Secure-1PSIDCC` / `__Secure-3PSIDCC` on Chromium (`cdp`/`cef`) targets while still skipping them for WKWebView (`native`).
  - Desktop `App.tsx` runs startup `autoCookieSync` for both `native` and `cdp`.
  - `cdpBrowser.ts` + `aiBrowserEngine.ts`: macOS `Meta+a` -> `commands: ["selectAll"]` + `fill()` clear fallback, bare `Accept-Language` (no double-q), dynamic real Chrome UA, `Navigator.prototype.webdriver` stealth, 2 MiB `fetch`/`net_body` + `truncated: true` + `saveAs`, `snapshot()` `only_within_viewport` + iframe/landmarks, `screenshot(clip)`, 2-arg `waitForFunction`, `click` hit-test (`INTERCEPTED_BY_ELEMENT`), untruncated `run()` `console.log`.
  - `hostd` `uniflo.ts` (`H1`) and `models.ts` (`H3`) remain comfortably under tight latency budgets.
- **B-300-03 (Floating Upper-Right PiP & Smooth Virtual Cursor Without Trail Lines)**:
  - `AiBrowserFloatingPiP.tsx` defaults to floating upper-right (`isDocked = false`, `is-below-head`, zero split-column void) and unifies both AI Browser and OpenCU `computerUse` portals with 3-pane split stale `agentKey` non-leak.
  - `AiBrowserCursorOverlay.tsx` renders smooth pointer glide + click/dblclick press-bounce & ripple animations with **zero `.aib-ghost-trail` SVG trail lines or dots**, plus cross-host cursor clock-skew normalization in `portalClient.ts`.
- **B-300-04 (Chat Multi-Image Gallery Sliver Fix & Space Efficiency)**:
  - `ChatTimeline.tsx` + `chat-tools.css` prevent intrinsic-dimensionless SVGs from collapsing into `2px` vertical slivers alongside PNGs, deduplicate exact paths, render compact uniform tiles (`is-solo`, `is-pair`, `is-gallery`), and fold `> 8` images cleanly with `+N 张` / `收起`.
- **B-300-05 (Settings › 外观 Alignment & Extensions/Icon-Theme P0+P1 QA Fixes)**:
  - `packages/protocol/src/fileIconThemes.ts` `mergeFileIconThemePack` prevents parent `lightPalette` bleed over child `palette` overrides and falls back when `extends` parent is deleted.
  - `themes.ts` + `index.html` block `image-set(`, `-webkit-image-set(`, `image(`, `cross-fade(` CSS exfiltration; mirror racing selects freshest `updatedAt` catalog (blocking stale jsDelivr cache); `DEFAULT_FILE_ICON_THEME_ID` shadowing is rejected; `FileTypeIcon.tsx` fixes `duotone` PDF contrast and `isBrightHex` across filled glyphs; `mobile/src/lib/extensions.ts` hardens `isValidThemeRegistryEntry`; `shellStore.ts` avoids debouncing `Escape` dismiss; `shortcuts.ts` detects macOS on Web/H5.
