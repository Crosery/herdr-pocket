# Desktop Red-Team Regression Ledger (v0.2.88)

Permanent executable bug-reproduction ledger paired with `tests/bugs/desktop-redteam-v0288-bugs.test.ts`.
Uses real headless Chromium DOM/CSS geometry measurement, real React SSR (`renderToStaticMarkup`), and real `apps/desktop/src` runtime modules.

## B-RT-05: ChatUI 1440p `content-visibility: auto` tail shortfall & SWR cache clamping `olderCursor` corruption
- **B-RT-05a**: On a `2560x1440` viewport (~`1200px` chat scroll height), compact folded thinking/tool rows (~`32-40px` each) place rows `#25..#30` inside the visible viewport while `.t3-chat-column > :not(:nth-last-child(-n+24))` still applies `content-visibility: auto`.
- **B-RT-05b**: `setCachedSessionEvents` in `apps/desktop/src/lib/sessionEventsCache.ts` clamps event arrays longer than `160` down to the newest `160` without updating `olderCursor` to the oldest retained event's `pos`, leaving `olderCursor: null` (killing scroll-up/autoFill) or creating a history gap on SWR hydration.

## B-RT-06: Local Mac 159 MB video preview stripped & loopback uploads mislabeled as P2P
- **B-RT-06a**: `stageOsDraggedItems` (`finderDrop.ts`) applies `shouldSkipVideoPreview` (>32 MB) even to zero-copy `pocket-local://` URLs backed by HTTP 206 Range streaming, and `hydrateAttachment` (`dropPreview.ts`) only restores `hostRef` `previewUrl` for images, stripping videos on reload.
- **B-RT-06b**: `uploadLargeFile.ts` stamps `transport: "http-p2p"` even when `isLoopback === true` (`127.0.0.1`), and `chatQueue.ts` hardcodes `(P2P直连)` for any `viaDirect` upload.

## B-RT-07: Zero inline `<video>` preview in ChatUI
- **Forensic symptom**: Sending or referencing `.mp4`/`.webm` video files in ChatUI renders plain text / paperclip chips with zero `<video>` player or inline preview card.

## B-RT-08: Browser cookie sync freeze storm, BrowserSpacesHub unclosable topbar toggle, thumbnail telemetry storm, and child WKWebView 60Hz cap
- **B-RT-08a**: `autoCookieSync.ts` re-runs full 2,435-cookie imports every ~65s on background window `focus` whenever Chrome mutates `Cookies-wal` mtime, freezing the UI for 570–601 ms (`4.5 fps`, `224 ms` frame, `220 ms` key paint lag) while typing in ChatUI.
- **B-RT-08b**: Clicking the topbar Browser Hub toggle button while the Hub modal is open triggers Radix outside-`pointerdown` (`closeBrowserHub()`), immediately followed by `onClick` (`toggleBrowserHub()`), re-opening the Hub on every click (6 clicks in 7s all logged `open: true`).
- **B-RT-08c**: `trackBrowserThumbQuality` emits duplicate telemetry entries on repeated identical thumbnails (17 redundant logs during Hub clicks).
- **B-RT-08d**: `apps/desktop/src-tauri/src/browser.rs` never disables WebKit's `PreferPageRenderingUpdatesNear60FPSEnabled` on child native `WKWebView` panels (unlike `mainwin.rs`), hard-capping ProMotion 120Hz panels at 60Hz while `WorkbenchView.tsx` hardcodes `"原生 60fps"`.
