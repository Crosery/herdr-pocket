# Bug Ledger: AI Browser Popup Flicker Loop & Freeze (`B-POP-01`..`B-POP-06`)

## Summary

Clicking a video link that opens a new tab (`target="_blank"`, such as a Bilibili homepage video card) inside an AI Browser space triggered a self-sustaining ping-pong oscillation between the opener page (`p1`, e.g. `2293x1284`) and the newly opened video page (`p2`, `1280x820`). Repeated page switches spawned a storm of paired `browser.act` (`cdp` + `eval`) RPCs and full-frame `captureOnce()` screenshots, spiking browser CPU, evicting the local loopback direct link, flooding the relay stream buffer, and leaving the user unable to enter the video page.

## Root Cause Chain

1. **Stale polled `space.pages` shadowed live `portalItem.aiBrowserPages` (`B-POP-05a`)**:
   - `AiBrowserTabPane.tsx` checked `if (space?.pages.length) return space.pages` before `portalPages` (`portalItem.aiBrowserPages`).
   - When `hostd` pushed a live `portal_event("updated")` for popup `p2`, `portalItem.url` updated immediately while `activePage?.label` remained stuck on stale `"p1"` until polled `browser.status` returned.
2. **Unconditional `prefers-color-scheme` write RPC storm on every URL change (`B-POP-05b`)**:
   - `AiBrowserTabPane.tsx` fired both `browser.act({ op: "cdp", cdpMethod: "Emulation.setEmulatedMedia" })` and `browser.act({ op: "eval", expression: buildColorSchemeScript(...) })` on every `currentUrl` change — even when `activeSiteColorScheme === "match"` (the default no-op state) — using the stale `activePage?.label` (`"p1"`).
3. **Passive/auxiliary `browser.act` ops silently hijacked `sp.activePage` (`B-POP-02`)**:
   - `AiBrowserEngine.act()` unconditionally executed `sp.activePage = curPg.label` inside `withPageWriteLock`, so delayed `cdp`, `eval`, `fetch`, or `import_cookies` calls targeting `"p1"` yanked `sp.activePage` back from `"p2"` to `"p1"`.
   - Combined with frequent background `onNetworkChange` broadcasts and staggered `browser.status` resolutions, this created a self-sustaining `p1 <-> p2` oscillation loop and trapped the view back on `p1`.
4. **Popup tabs never inherited active stage viewport & lacked concurrent attach dedup (`B-POP-03`)**:
   - `AiBrowserEngine.handlePopupTarget()` attached popup targets at Chromium's default `1280x820` without inheriting the space's active viewport (`lastViewport` / opener viewport), and did not deduplicate concurrent attach calls for the same `targetId`.
5. **Stream teardown on `space?.pages.length` & stale frame emission during tab switch (`B-POP-04`, `B-POP-05c`)**:
   - `AiBrowserTabPane.tsx` listed numeric `space?.pages.length` in `subscribePortalFrames`'s dependency array, tearing down and reopening the live portal stream whenever a popup opened.
   - `PortalManager` emitted async `captureOnce()` and `setImmediate` frames without checking that `session` was still the active session for `portalId`, and did not pause the previous tab's screencast immediately on tab switch.

## Covered Invariants

| ID | Invariant |
| --- | --- |
| `B-POP-01` | Full-chain click -> `target="_blank"` popup stays monotonically on `p2` with 0 `p2->p1` bounces, 0 default `"match"` `browser.act` spam, and inherited viewport. |
| `B-POP-02` | `op: "cdp"`, `op: "eval"`, `op: "fetch"`, and `op: "import_cookies"` targeting a non-active page execute on that page without mutating `sp.activePage` (while preserving `withPageWriteLock` and `TAKEN_OVER`). |
| `B-POP-03` | `handlePopupTarget`, `tabs open`, and `tabs switch` propagate the space's stage viewport onto the newly active session and deduplicate concurrent popup attaches. |
| `B-POP-04` | `PortalManager` drops stale async `captureOnce()` / queued frames after `sessionChanged` and immediately pauses the deactivated tab's screencast when no watchers remain. |
| `B-POP-05` | Desktop `resolveActiveBrowserPages` prioritizes live `portalItem.aiBrowserPages` / `aiBrowserPageLabel`, `shouldDispatchSiteColorSchemeSync` skips default no-op `"match"`, and `subscribePortalFrames` never tears down on page count changes. |
| `B-POP-06` | Rapid multi-popup burst with concurrent stale `cdp`/`eval` RPCs and high-frequency network ticks sustains 0 backwards activePage jumps and 100% viewport consistency. |
| `B-POP-07` | `CdpSession.setViewport` updates underlying browser window bounds via `Browser.getWindowForTarget` + `Browser.setWindowBounds` before `Emulation.setDeviceMetricsOverride` and serializes behind in-flight `Page.captureScreenshot` calls so Chromium `--headless=new` does not snap `window.innerWidth` back to `1280x820`. |
| `B-POP-08` | Deterministic chaos stress (50 rapid popups including concurrent duplicate attaches + 2,500+ interleaved stale `cdp`/`eval`/`fetch` RPCs & network ticks) sustains 0 backwards jumps, 0 leaked background screencasts, and 100% viewport fidelity across all 51 pages. |
| `B-POP-09` | `CdpSession.connect({ skipInitialNavigate: true })` kicks off initial `captureOnce` asynchronously so heavy video popups attach and switch active tab immediately instead of stalling for 5s+ behind first compositor paint. |
| `B-POP-10` | `handlePopupTarget` delivers each popup once (resolving active `popupWaiters` without duplicating into `recentPopupsBySpace`). |
