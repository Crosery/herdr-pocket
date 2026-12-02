# Native 60fps Built-in Browser Workbench Parity & Legacy-UA Anti-Poisoning Ledger

Executable failing-first TDD specification for bringing Herdr Pocket's default native 60fps built-in browser (`WebPane` in `apps/desktop/src/views/WorkbenchView.tsx`) to full workbench parity with shared toolbar/overlay primitives, native WKWebView IPC commands, z-order occlusion protection, legacy-UA downgrade URL anti-poisoning & auto-recovery, and `AiBrowserTabPane` / `ShellWork` parity fixes.

All 19 tests in [`tests/bugs/browser-native-workbench-parity-bugs.test.ts`](./browser-native-workbench-parity-bugs.test.ts) assert the **expected target contract** and fail strictly on `ERR_ASSERTION` against unmodified production code (zero loader or syntax errors).

## Reproduction Command

Run directly from repository root (zero external loader flags required):

```sh
node --test tests/bugs/browser-native-workbench-parity-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location (`file:line`) | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `BUG-NAT-001` | Critical | `apps/desktop/src/views/WorkbenchView.tsx:1663-2001` | `BUG-NAT-001a`, `BUG-NAT-001b` | Verified Failing |
| `BUG-NAT-002` | High | `apps/desktop/src/components/BrowserParityToolbar.tsx` (new); `apps/desktop/src/components/BrowserParityStageOverlays.tsx` (new); `apps/desktop/src/components/BrowserAnnotationOverlay.tsx:130,784-820` | `BUG-NAT-002a`, `BUG-NAT-002b` | Verified Failing |
| `BUG-NAT-003` | Critical | `apps/desktop/src/views/WorkbenchView.tsx:1836-1865,2062-2168,2234-2331` | `BUG-NAT-003a`, `BUG-NAT-003b` | Verified Failing |
| `BUG-NAT-004` | Critical | `apps/desktop/src-tauri/src/browser.rs:511-513,764-915`; `apps/desktop/src-tauri/src/lib.rs:772-780`; `apps/desktop/src-tauri/Cargo.toml:24,64,68`; `apps/desktop/src/lib/bridge.ts:1446-1475`; `apps/desktop/src/lib/native.ts:547-568` | `BUG-NAT-004a`, `BUG-NAT-004b`, `BUG-NAT-004c`, `BUG-NAT-004d` | Verified Failing |
| `BUG-NAT-005` | Critical | `apps/desktop/src/lib/browserUx.ts:1-875`; `apps/desktop/src/lib/browserSpaces.ts:58-78,273-291`; `apps/desktop/src-tauri/src/browser.rs:341-381,443-452,539-602` | `BUG-NAT-005a`, `BUG-NAT-005b`, `BUG-NAT-005c`, `BUG-NAT-005d` | Verified Failing |
| `BUG-NAT-006` | High | `apps/desktop/src/views/WorkbenchView.tsx:1775-1884` | `BUG-NAT-006a`, `BUG-NAT-006b` | Verified Failing |
| `BUG-NAT-007` | High | `apps/desktop/src/components/AiBrowserTabPane.tsx:1018-1037,1282-1316,1421-1560,2386-2491`; `apps/desktop/src/shell/ShellWork.tsx:2546-2597,3354-3450` | `BUG-NAT-007a`, `BUG-NAT-007b`, `BUG-NAT-007c` | Verified Failing |

---

## Pinned Shared Contracts

### 1. New Shared Browser Parity Modules
- `apps/desktop/src/components/BrowserParityToolbar.tsx` exporting `BrowserParityToolbar`
  - Accepts props including `address`, `zoom`, `viewportPreset`, `annotationCount`, `engineLabel`, `grabActive`, `annotateActive`, `markupActive`, `historyOpen`, `moreOpen`, `canGoBack`, `canGoForward`, `loading`, `currentHost`, and toolbar action callbacks (`onAddressChange`, `onSubmitAddress`, `onBack`, `onForward`, `onReload`, `onOpenHub`, `onToggleGrab`, `onToggleAnnotate`, `onToggleMarkup`, `onToggleHistory`, `onToggleFind`, `onOpenDevTools`, `onResetZoom`, `onResetViewport`, `onSplitBeside`, `onToggleMore`).
  - Renders zoom badge (e.g. `125%`), viewport preset badge (e.g. `375 × 667`), numeric annotation count badge when `annotationCount > 0`, and Pocket primitives only (zero raw `<select>`, zero raw `<input type="checkbox">`, zero emojis).
- `apps/desktop/src/components/BrowserParityStageOverlays.tsx` exporting `BrowserParityStageOverlays`
- `apps/desktop/src/lib/browserEngineAdapter.ts`
- `apps/desktop/src/lib/useBrowserParityController.ts`
- `apps/desktop/src/components/BrowserAnnotationOverlay.tsx`: optional `defaultTrayOpen?: boolean` prop initializing expanded tray state (`useState(Boolean(defaultTrayOpen))`) so the expanded tray and its `PocketSwitch` (`role="switch"`) are SSR-verifiable.

### 2. Legacy-UA Downgrade URL Anti-Poisoning & Recovery Exports
- `apps/desktop/src/lib/browserUx.ts`:
  - `isLegacyUaDowngradeUrl(rawUrl: string): boolean`
  - `recoverLegacyUaDowngradeUrl(rawUrl: string): string | null`
  - `resolveDowngradeRecoveryAction(input: { currentUrl: string; previousUrl?: string | null; attemptCount: number; maxAttempts?: number }): { action: "recover" | "none"; targetUrl?: string; clearHttpCache: boolean; nextAttemptCount: number }`
- `apps/desktop/src/lib/browserSpaces.ts`:
  - `loadInitial()` recovers/sanitizes poisoned legacy-UA downgrade URLs (such as `https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html` -> `https://www.bilibili.com/`) in both `spaces[*].tabs[*].url` and `bookmarks`.
  - `updateBrowserTab()` refuses to insert downgrade URLs into `bookmarks`, and updates an existing bookmark's `title` when a subsequent title event arrives instead of preserving a truncated 48-char raw URL label.
- `apps/desktop/src-tauri/src/browser.rs`:
  - `recover_legacy_ua_url(&Url) -> Option<Url>` applied in `open()`/`parse_target()` and guarded 1-shot recovery in `on_page_load`.
  - `reset_http_cache_then_load` clears `WKWebsiteDataTypeFetchCache` alongside disk/memory caches and re-asserts `setCustomUserAgent`.
  - `clear_first` chains target navigation inside the async cache-removal completion handler (no fire-and-forget `clear_all_browsing_data()` immediately followed by synchronous `w.navigate(target)`).

### 3. Native WKWebView Commands & Event Bridge
- Rust commands in `apps/desktop/src-tauri/src/browser.rs`, registered in `apps/desktop/src-tauri/src/lib.rs`, and bridged in `apps/desktop/src/lib/bridge.ts` + `apps/desktop/src/lib/native.ts`:
  - `browser_capture_screenshot` -> `browserCaptureScreenshot` (full-resolution lossless PNG `data:image/png;base64,`, distinct from 320pt JPEG `browser_snapshot`)
  - `browser_eval` -> `browserEval`
  - `browser_grab_set_mode` -> `browserGrabSetMode`
  - `browser_pins_sync` -> `browserPinsSync`
  - `browser_set_zoom` -> `browserSetZoom`
  - `browser_find` -> `browserFind`
  - `browser_set_color_scheme` -> `browserSetColorScheme`
  - `browser_open_devtools` -> `browserOpenDevtools` (`"devtools"` feature in `Cargo.toml` + `.devtools(true)` on browser panels)
  - Event `"browser://guest-event"` -> `onBrowserGuestEvent` (macOS `WKContentWorld::defaultClientWorld` + `WKScriptMessageHandler` with `removeScriptMessageHandlerForName_contentWorld` cleanup in `browser_close`, plus `on_document_title_changed` fallback for non-macOS).

---

## Detailed Defect Ledger

### BUG-NAT-001 (Critical): Mounted `<WebPane />` lacks native workbench parity toolbar and shared parity stack
- **Location**: `apps/desktop/src/views/WorkbenchView.tsx:1663-2001`
- **Expected**: Real React SSR mount of `<WebPane tab={{ id: "w1", url: "https://example.com" }} active ... />` renders Element Grab (`抓取页面元素上下文`), Design Annotations (`添加设计批注`), 7-Tool Screenshot Markup (`截图涂鸦标注`), History (`浏览历史`), DevTools (`开发者工具`), Find (`页面内查找`), `原生 60fps` engine pill, Cookie Import, Split, and More (`更多浏览器操作`) with Pocket UI hygiene (zero raw `<select>`, zero `<input type="checkbox">`, zero emojis), backed by shared parity modules.
- **Actual**: `<WebPane />` renders only navigation arrows, a plain URL input with `原生 60fps`, file search, split, cookie import, and a minimal `⋯` menu; all 6 parity tools and shared modules are missing.

### BUG-NAT-002 (High): Shared `<BrowserParityToolbar />` and `<BrowserParityStageOverlays />` do not exist; annotation tray `PocketSwitch` cannot be SSR-mounted open
- **Location**: `apps/desktop/src/components/BrowserParityToolbar.tsx` (missing), `apps/desktop/src/components/BrowserParityStageOverlays.tsx` (missing), `apps/desktop/src/components/BrowserAnnotationOverlay.tsx:130,784-820`
- **Expected**: `<BrowserParityToolbar />` renders zoom (`125%`), viewport (`375 × 667`), numeric annotation badge (`3`), and all parity controls cleanly; `<BrowserMarkupOverlay />`, `<BrowserFindBar />`, `<BrowserAnnotationOverlay defaultTrayOpen />`, and `<BrowserParityStageOverlays />` all mount cleanly via `renderToStaticMarkup` with zero Pocket UI violations.
- **Actual**: `BrowserParityToolbar.tsx` and `BrowserParityStageOverlays.tsx` do not exist yet, and `BrowserAnnotationOverlay` hardcodes `useState(false)` for `trayOpen` without `defaultTrayOpen`.

### BUG-NAT-003 (Critical): Native WKWebView occludes `⋯` More menu and other overlays; no frozen backdrop preview or docked strip coordination
- **Location**: `apps/desktop/src/views/WorkbenchView.tsx:1836-1865,2062-2168,2234-2331`
- **Expected**: `WebPane` hides native WKWebView (`browserSetVisible(..., false)`) whenever `overlays > 0`, `morePos`/`moreOpen`, `historyPos`/`historyOpen`, `urlSuggestionsOpen`, `markupOpen`/`markupActive`, annotation comment card / grab sheet, or `loadFailure` is active; renders a frozen backdrop preview `<img>` while hidden behind overlays; and mounts docked Find bar / Annotation tray coordinated outside `hostRef` so `ResizeObserver` shrinks WKWebView cleanly.
- **Actual**: `shouldShow = active && !hidden && overlays === 0 && !localPath && !isBlankStart` ignores `morePos` and all other parity overlays, causing the native `NSView` to paint above React popovers, and renders nothing inside `hostRef` when hidden.

### BUG-NAT-004 (Critical): Native Rust command surface, release DevTools, full-res PNG capture, and isolated macOS guest IPC are missing
- **Location**: `apps/desktop/src-tauri/src/browser.rs:511-513,764-915`; `apps/desktop/src-tauri/src/lib.rs:772-780`; `apps/desktop/src-tauri/Cargo.toml:24,64,68`; `apps/desktop/src/lib/bridge.ts:1446-1475`; `apps/desktop/src/lib/native.ts:547-568`
- **Expected**: All 8 commands (`browser_capture_screenshot`, `browser_eval`, `browser_grab_set_mode`, `browser_pins_sync`, `browser_set_zoom`, `browser_find`, `browser_set_color_scheme`, `browser_open_devtools`) are implemented in `browser.rs`, registered in `lib.rs`, and wrapped in `bridge.ts` + `native.ts` alongside `onBrowserGuestEvent` (`browser://guest-event`); `browser_capture_screenshot` outputs lossless PNG (`NSBitmapImageFileType::PNG` / `data:image/png;base64,`) at full viewport resolution; `Cargo.toml` enables `tauri`'s `"devtools"` feature and `objc2-web-kit`/`objc2-app-kit` parity features; `browser.rs` sets `.devtools(true)` on browser child panels and uses `WKContentWorld::defaultClientWorld` + `WKScriptMessageHandler` with `removeScriptMessageHandlerForName_contentWorld` cleanup in `browser_close` plus an `on_document_title_changed` fallback.
- **Actual**: None of the 8 commands or `browser://guest-event` exist; `browser.rs:513` disables DevTools in release via `.devtools(cfg!(debug_assertions))`; only 320pt JPEG `browser_snapshot` exists.

### BUG-NAT-005 (Critical): Legacy-UA downgrade URL poisoning loops in `browserSpaces.ts` and unhardened cache/redirect paths in `browser.rs`
- **Location**: `apps/desktop/src/lib/browserUx.ts`; `apps/desktop/src/lib/browserSpaces.ts:58-78,273-291`; `apps/desktop/src-tauri/src/browser.rs:341-381,443-452,539-602`
- **Expected**:
  - `browserUx.ts` exports `isLegacyUaDowngradeUrl`, `recoverLegacyUaDowngradeUrl`, and `resolveDowngradeRecoveryAction` (1-shot HTTP cache clear + recovery capped by `maxAttempts`, zero false positives on normal URLs).
  - `browserSpaces.ts` sanitizes poisoned legacy-UA downgrade URLs on `loadInitial()`, refuses to bookmark them in `updateBrowserTab()`, and replaces truncated 48-char raw-URL bookmark labels once a real `title` event arrives.
  - `browser.rs` implements `recover_legacy_ua_url` in `open()`/`parse_target()` and `on_page_load`, clears `WKWebsiteDataTypeFetchCache` and re-asserts `setCustomUserAgent` in `reset_http_cache_then_load`, and chains `clear_first` navigation after async cache deletion completes.
- **Actual**: Persisted `activity-CjJbuaD7Xw.html` tab and bookmark entries survive reload untouched; `updateBrowserTab` bookmarks downgrade URLs and never updates truncated URL titles when `kind: "title"` arrives; `browser.rs` lacks `recover_legacy_ua_url`, omits `WKWebsiteDataTypeFetchCache` and `setCustomUserAgent` re-assertion, and calls fire-and-forget `clear_all_browsing_data()` immediately before `w.navigate(target)`.

### BUG-NAT-006 (High): `WebPane` omits shared history recording, omnibox suggestions, shortcuts, and load-error recovery
- **Location**: `apps/desktop/src/views/WorkbenchView.tsx:1775-1884`
- **Expected**: `WebPane` records visits through `recordSharedBrowserHistory`, uses `normalizeBrowserAddress` + `rankOmniboxSuggestions` + `matchBrowserShortcut`, and classifies `e.kind === "error"` via `classifyBrowserLoadFailure` with retry backoff (`nextLoadRetryDelayMs`).
- **Actual**: `WebPane` never writes to shared history, uses plain `toUrl` without omnibox suggestions or keyboard shortcuts, and drops `e.kind === "error"` payloads after calling `setLoading(false)`.

### BUG-NAT-007 (High): `AiBrowserTabPane` CEF regressions and missing `onSendToAgent` handoff wiring in `ShellWork.tsx`
- **Location**: `apps/desktop/src/components/AiBrowserTabPane.tsx:1018-1037,1282-1316,1421-1560,2386-2491`; `apps/desktop/src/shell/ShellWork.tsx:2546-2597,3354-3450`
- **Expected**:
  - `AiBrowserTabPane` keeps the live CEF surface visible during grab/annotation states, wires `annotationBridgePayload` instead of `void annotationBridgePayload;`, supports CEF Find-in-page, CEF per-site color-scheme, and CEF DOM grab probing, renders a numeric badge on the Annotate toolbar button, and exposes a DevTools toolbar button (`aria-label="开发者工具"`).
  - `ShellWork.tsx` wires `onSendToAgent` into BOTH `<NativeWebSpaceTabHost />` (forwarded to `<WebPane />`) and `<AiBrowserTabPane />`.
- **Actual**: `cefSurfaceVisible` blanks CEF whenever `grabState.status !== "idle"` or `pageAnnotations.length > 0`; `void annotationBridgePayload;` discards guest pin syncing; CEF Find returns `0/0`, color-scheme returns early, and DOM probe skips CEF; Annotate button has no count badge and no DevTools button; `ShellWork.tsx` omits `onSendToAgent` on both hosts.
