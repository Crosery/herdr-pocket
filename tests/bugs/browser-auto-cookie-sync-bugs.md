# Default Automatic Full Chrome Cookie Sync Bug & Contract Ledger

Executable failing-first TDD regression, runtime contract, real React SSR, and Rust/CEF seam specification for **Default Automatic Full Chrome Cookie Sync** across all three desktop browser engines:

- **Native 60fps (`WKWebView` / WebView2)**
- **Standalone CEF 158 (`herdr-pocket-cef`)**
- **Local Hostd CDP Chromium (`AiBrowserEngine`)**

All 21 test cases across 10 bug groups (`BUG-AUTOCOOKIE-01` .. `BUG-AUTOCOOKIE-10`) in [`tests/bugs/browser-auto-cookie-sync-bugs.test.ts`](./browser-auto-cookie-sync-bugs.test.ts) assert the **expected target contract** and fail strictly on `ERR_ASSERTION` against unmodified HEAD (`5247aa2`) with zero loader or syntax crashes.

## Reproduction Command

Run directly from repository root (zero external loader flags required):

```sh
node --test tests/bugs/browser-auto-cookie-sync-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location (`file:line`) | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `BUG-AUTOCOOKIE-01` | Critical | `packages/protocol/src/index.ts:3609-3614,3711-3714`; `apps/desktop/src-tauri/src/config.rs:56,83,153-159`; `apps/desktop/src-tauri/src/cookies/mod.rs:1580,1922,1985`; `apps/desktop/src-tauri/src/cef_host.rs:3013` | `01a`, `01b` | Verified Failing |
| `BUG-AUTOCOOKIE-02` | Critical | `apps/desktop/src/lib/autoCookieSync.ts` (new); `apps/desktop/src/App.tsx:313-321`; `apps/desktop/src/views/WorkbenchView.tsx:1951-1955` | `02a`, `02b` | Verified Failing |
| `BUG-AUTOCOOKIE-03` | High | `apps/desktop/src-tauri/src/cookies/mod.rs:246-294`; `apps/desktop/src-tauri/src/lib.rs:830-835`; `apps/desktop/src/lib/bridge.ts:1860-2065`; `apps/desktop/src/lib/native.ts:598-611` | `03a`, `03b` | Verified Failing |
| `BUG-AUTOCOOKIE-04` | High | `apps/desktop/src/lib/autoCookieSync.ts` (new); `apps/desktop/src-tauri/src/cookies/mod.rs:853-916` | `04a`, `04b` | Verified Failing |
| `BUG-AUTOCOOKIE-05` | Critical | `apps/desktop/src/lib/autoCookieSync.ts` (new); `apps/desktop/src-tauri/src/cookies/mod.rs:892-896,1041-1073` | `05a`, `05b` | Verified Failing |
| `BUG-AUTOCOOKIE-06` | High | `apps/desktop/src/lib/autoCookieSync.ts` (new) | `06a` | Verified Failing |
| `BUG-AUTOCOOKIE-07` | Critical | `apps/desktop/src/lib/autoCookieSync.ts` (new); `apps/desktop/src/components/AiBrowserTabPane.tsx:525-572,2559-2576`; `apps/desktop/src/components/BrowserSpacesHub.tsx:730-740,873-927` | `07a`, `07b` | Verified Failing |
| `BUG-AUTOCOOKIE-08` | Critical | `plugins/pocket/ai-browser/cef/engine/src/main.rs:215-221`; `plugins/pocket/ai-browser/cef/engine/src/{ipc.rs:294-320,engine.rs:1189-1343}`; `apps/desktop/src-tauri/src/cef_host.rs:2990-3028`; `apps/desktop/src/components/{BrowserSpacesHub.tsx:522,873-927,1318-1342,AiBrowserTabPane.tsx:2559-2576}` | `08a`, `08b`, `08c` | Verified Failing |
| `BUG-AUTOCOOKIE-09` | High | `apps/desktop/src-tauri/src/cookies/mod.rs:1449-1570` | `09a`, `09b` | Verified Failing |
| `BUG-AUTOCOOKIE-10` | Critical | `apps/desktop/src/components/CookieImport.tsx:52-455`; `apps/desktop/src/views/settings/Panes.tsx:669-682`; `apps/desktop/src/lib/autoCookieSync.ts` (new); `apps/desktop/src-tauri/src/cookies/mod.rs` | `10a`, `10b`, `10c` | Verified Failing |

---

## Pinned Shared Contracts

### 1. Config Schema (`packages/protocol/src/index.ts` & `apps/desktop/src-tauri/src/config.rs`)
- Keep `browser.cookieImport: "ask" | "off"` (default `"ask"`) as the master privacy kill-switch (`"off"` blocks ALL 5 Rust cookie commands and all JS triggers).
- Add `browser.autoImportCookies: boolean` (default `true`; Rust `Native::browser_auto_import_cookies: bool`).
- Add `browser.autoImportSource: string` (default `"auto"`; Rust `Native::browser_auto_import_source: String`).

### 2. Desktop Auto-Sync Controller (`apps/desktop/src/lib/autoCookieSync.ts`)
- `export type AutoCookieTarget = "native" | "cef" | "cdp";`
- `export type AutoCookieSyncStatus = "synced" | "unchanged" | "disabled" | "remote_skipped" | "no_source" | "needs_panel" | "permission_denied" | "source_locked" | "throttled" | "error";`
- `export const AUTO_COOKIE_SYNC_STORAGE_KEY = "hp-auto-cookie-sync-v1";`
- `export function makeAutoCookieTargetKey(target: AutoCookieTarget, spaceId?: string): string`
  - Returns `spaceId?.trim() ? `${target}:${spaceId.trim()}` : target` (e.g. `"native"`, `"cef"`, `"cef:space-1"`, `"cdp:space-2"`).
- `export function createAutoCookieSyncController(opts)`:
  - Options: `{ backend: { getSourceFingerprint, runAutoSync }, getConfig, storage?, now?, throttleMs?, backoffScheduleMs? }`.
  - Default `throttleMs = 60_000`; default `backoffScheduleMs = [5 * 60_000, 15 * 60_000, 30 * 60_000]`.
  - Methods: `syncTarget(req)`, `getState()`, `clearPermissionDenied()`, `subscribe(cb)`.
  - Behavior invariants:
    - `cookieImport === "off"` disables ALL triggers (including `manual`/`force`) with 0 backend calls (`status: "disabled"`).
    - `autoImportCookies === false` disables automatic triggers (`startup`, `first-panel`, `space-open`, `focus`) with 0 backend calls (`status: "disabled"`).
    - `isLocalHost === false` returns `status: "remote_skipped"` with 0 backend calls.
    - `needs_panel` on `startup` does NOT store a synced record and does NOT throttle a subsequent `first-panel` retry.
    - Unchanged fingerprint returns `status: "unchanged"` with 0 `runAutoSync` calls (including across app restarts rehydrated from `storage`).
    - Rapid `focus` calls within `throttleMs` return `status: "throttled"` with 0 backend calls.
    - `permission_denied` sets `getState().permissionDenied = true` and short-circuits non-interactive triggers with 0 backend calls until `trigger: "manual", interactive: true` or `clearPermissionDenied()`.
    - `source_locked` applies exponential backoff (`5m -> 15m -> 30m`) before next non-manual retry.
    - Per-target single-flight deduplication ensures concurrent calls on the same `targetKey` share one `runAutoSync` execution while distinct target keys run independently.
    - Silent automatic triggers pass `interactive: false, reloadPanels: false`.
    - `localStorage` (`hp-auto-cookie-sync-v1`), `getState()`, and scrubbed `reason` strings NEVER persist or expose raw cookie values (`Cookie:`, `Set-Cookie:`, `cookie=`, `token=`, etc.).

### 3. Rust Commands & JS Bridge (`cookies/mod.rs`, `cef_host.rs`, `lib.rs`, `bridge.ts`, `native.ts`)
- `cookie_source_fingerprint` <-> `cookieSourceFingerprint(preferredSource?)`
- `cookie_auto_sync` <-> `cookieAutoSync(req)`
- Both registered in `tauri::generate_handler!` in `apps/desktop/src-tauri/src/lib.rs`.
- `cookies/mod.rs`:
  - Smart profile resolution for `"auto"` / `"chrome"`: Chrome `Local State` `/profile/last_used` -> newest mtime (`Cookies` / `Cookies-wal`) -> `Default` -> fallback.
  - 3-file fingerprint over `Cookies`, `Cookies-wal`, and `Cookies-journal` (zero DB copy, zero Keychain access) returning `fingerprint` + `latest_mtime_ms` (`latestMtimeMs`).
  - In-process key cache (`OnceLock<Mutex<...>>`), macOS Keychain denial handling for `-128`, `-25293`, and `-25308` without re-prompting when `!interactive`, and Windows `ERROR_SHARING_VIOLATION` (code 32) mapped to `"source_locked"`.
  - `write_plains_to_webview(..., reload_panels: bool)` gates `browser::reload_matching_panels(app, wanted)` (`false` for silent background auto-sync, `true` for manual import).
  - `write_macos_persistent_cookies` retains `data_store` inside BOTH `RcBlock::new` completion handlers so async WebKit cookie flush completes even when no `WKWebView` panel is open.
  - Error reasons scrubbed via `crate::redact::text` / `line` / `value`.

### 4. CEF Engine Persistence & Ephemeral Isolation (`plugins/pocket/ai-browser/cef/engine/src/`)
- `main.rs`: set `settings.persist_session_cookies = 1;` before `cef::initialize(...)`.
- `ipc.rs` & `engine.rs`: `POST /v1/cookies/import` accepts optional `spaceId` / `space_id`; when matched in `EPHEMERAL_CONTEXTS`, `engine::import_cookies` writes to and flushes that `RequestContext`'s `cookie_manager(...)` instead of `cookie_manager_get_global_manager`.
- `apps/desktop/src-tauri/src/cef_host.rs`: forwards optional `space_id` (`spaceId`) on `/v1/cookies/import`.

### 5. UI Controls & SSR Testability (`CookieImport.tsx`, `settings/Panes.tsx`, `BrowserSpacesHub.tsx`, `AiBrowserTabPane.tsx`)
- `CookieImportDialog` accepts optional `autoSyncController?: AutoCookieSyncController` (defaulting to the desktop singleton controller) so SSR and unit tests can mount the live `permission_denied` status bar cleanly.
- Top section of `CookieImportDialog` (always rendered when `open` and `supported` are true) renders `<PocketSwitch>` (`browser.autoImportCookies`), `<PocketSelect>` (`browser.autoImportSource`), and when `permissionDenied` is active renders a non-blocking status bar with a `"重新授权并同步"` button (`trigger: "manual", interactive: true`).
- Settings `BrowserPane` renders `<PocketSwitch>` (`browser.autoImportCookies`) and `<PocketSelect>` (`browser.autoImportSource`) when `browser.cookieImport !== "off"`.
- Zero raw `<select>`, zero raw `<input type="checkbox">`, zero emojis.

---

## Detailed Defect Ledger

### BUG-AUTOCOOKIE-01 (Critical): Missing auto-sync config defaults & bypassed `cookieImport == "off"` kill-switch (BUG-H4)
- **Expected**: `browser.autoImportCookies` (default `true`) and `browser.autoImportSource` (default `"auto"`) exist in both protocol and Rust `config.rs`; ALL 5 Rust cookie commands (`cookie_import`, `cookie_import_file`, `cookie_inject_cdp`, `cef_cookies_import`, `cookie_auto_sync`) enforce `browser.cookieImport == "off"`.
- **Actual**: Neither config key exists, `cookie_auto_sync` does not exist, and `cookie_inject_cdp` (`cookies/mod.rs:1922`) and `cef_cookies_import` (`cef_host.rs:3013`) do not check `browser_cookie_import == "off"`.

### BUG-AUTOCOOKIE-02 (Critical): No proactive startup or deferred first-panel automatic full cookie sync
- **Expected**: Startup triggers silent non-interactive `"native"` sync (`reloadPanels: false`); when `needs_panel` is returned (Windows/Linux/macOS <14), first `WebPane` open retries immediately without 60s throttle; `App.tsx` and `WorkbenchView.tsx` wire startup, first-panel, and focus sync.
- **Actual**: `apps/desktop/src/lib/autoCookieSync.ts` does not exist; neither `App.tsx` nor `WorkbenchView.tsx` triggers automatic cookie sync.

### BUG-AUTOCOOKIE-03 (High): Missing smart Chrome `last_used` profile ranking & fingerprint/auto-sync bridge
- **Expected**: `cookies/mod.rs` ranks Chrome profiles via `Local State` `last_used` -> newest mtime -> `Default` -> fallback, exposes `cookie_source_fingerprint` + `cookie_auto_sync`, registers both in `lib.rs`, and bridges `cookieSourceFingerprint` / `cookieAutoSync` in `bridge.ts` + `native.ts`.
- **Actual**: `cookies/mod.rs` only sorts `Default` first without checking `last_used` or mtime, and neither command exists in Rust or JS bridges.

### BUG-AUTOCOOKIE-04 (High): No 3-file WAL fingerprint skip or 60s focus throttle
- **Expected**: Cheap 3-file (`Cookies`, `Cookies-wal`, `Cookies-journal`) stat fingerprint skips unchanged DBs (0 Keychain/decrypt calls), detects WAL-only writes after 60s throttle, throttles rapid focus bursts with 0 backend calls, and persists metadata across restarts.
- **Actual**: No fingerprint command or throttle controller exists; every import copies and decrypts unconditionally.

### BUG-AUTOCOOKIE-05 (Critical): Uncached Keychain key, missing `-25308` & denial anti-spam latch, and no Win32 lock backoff
- **Expected**: In-process `OnceLock<Mutex<...>>` key cache avoids repeated Keychain reads; `-128`/`-25293`/`-25308` latch non-interactive retries with 0 prompts until explicit `manual` + `interactive: true`; Windows code 32 maps to `"source_locked"` with `5m -> 15m -> 30m` backoff.
- **Actual**: `cookies/mod.rs:1041-1054` calls Keychain on every import with no cache, omits `-25308`, and returns a hard error on Windows code 32.

### BUG-AUTOCOOKIE-06 (High): No per-target single-flight deduplication
- **Expected**: 5 concurrent `syncTarget({ target: "native" })` calls invoke `runAutoSync` strictly once (`maxConcurrent === 1`) while distinct targets (`"cef:space-1"`) run independently.
- **Actual**: No auto-sync controller or single-flight map exists.

### BUG-AUTOCOOKIE-07 (Critical): No privacy toggle OFF or remote-host isolation guard for auto-sync
- **Expected**: `autoImportCookies: false` or `cookieImport: "off"` returns `"disabled"` (0 calls); `isLocalHost: false` returns `"remote_skipped"` (0 calls); `AiBrowserTabPane.tsx` and `BrowserSpacesHub.tsx` gate auto-sync strictly on local host.
- **Actual**: Auto-sync controller and local-host gating do not exist.

### BUG-AUTOCOOKIE-08 (Critical): CEF drops session cookies on restart (BUG-H1), ephemeral CEF leaks into global store (BUG-H2), and Hub defaults to no/single-domain inheritance
- **Expected**: CEF `main.rs` sets `settings.persist_session_cookies = 1`; CEF `/v1/cookies/import` accepts `spaceId` and targets `EPHEMERAL_CONTEXTS` `RequestContext::cookie_manager` for ephemeral spaces; `BrowserSpacesHub.tsx` defaults local inheritance to full `["*"]` when `autoImportCookies` is on; `AiBrowserTabPane.tsx` auto-hydrates local spaces while isolating ephemeral CEF contexts.
- **Actual**: `persist_session_cookies` is unset (`0`); CEF always writes to `cookie_manager_get_global_manager`; `BrowserSpacesHub.tsx` hardcodes `useState(false)` and `domains: [targetDomain]`; `AiBrowserTabPane.tsx` never auto-hydrates and passes `useCefDirect: Boolean(cefTab)` without ephemeral isolation.

### BUG-AUTOCOOKIE-09 (High): Background sync force-reloads all open tabs (BUG-H3) & drops `WKWebsiteDataStore` before async flush (BUG-H5)
- **Expected**: `write_plains_to_webview` gates `browser::reload_matching_panels` behind `reload_panels` (`false` for silent auto-sync, `true` for manual import); `write_macos_persistent_cookies` retains `data_store` inside both `RcBlock::new` completion blocks.
- **Actual**: `cookies/mod.rs:1566-1568` reloads unconditionally on wildcard imports, and `cookies/mod.rs:1481-1502` drops `data_store` at the end of the main-thread closure before WebKit invokes the async completion handler.

### BUG-AUTOCOOKIE-10 (Critical): Missing Pocket UI auto-sync controls & cookie-value leakage scrubbing
- **Expected**: Real React SSR mounts of `<CookieImportDialog />` and Settings `<BrowserPane />` expose `<PocketSwitch>` (`browser.autoImportCookies`), `<PocketSelect>` (`browser.autoImportSource`), and non-blocking `permission_denied` status bar (`"重新授权并同步"`) with zero Pocket UI violations; `localStorage` (`hp-auto-cookie-sync-v1`), `getState()`, error reasons, and Rust `cookie_auto_sync` never store or leak raw cookie values.
- **Actual**: Neither UI view renders auto-sync controls or Keychain denial status bar, and no scrubbed auto-sync metadata store exists.
