# Browser Full Cookie Import Bug & Contract Ledger

Executable failing-first TDD suite verifying full-profile cookie import (`每次导入是全量导入`) across the desktop bridge, desktop cookie-import UI, hostd loopback HTTP bridge & CDP cookie injector, shared protocol contract, native Rust cookie reader, and standalone CEF engine.

All tests in [`tests/bugs/browser-cookie-import-bugs.test.ts`](./browser-cookie-import-bugs.test.ts) assert the **expected full-import behavior** and currently fail strictly on `ERR_ASSERTION` against unmodified production code.

## Reproduction Command

Run directly from repository root (zero external loader required):

```sh
node --test tests/bugs/browser-cookie-import-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location (`file:line`) | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-COOKIE-01` | Critical | `apps/desktop/src/lib/bridge.ts:1887-1916` | `BUG-COOKIE-01: desktop bridge importCookies() defaults to full multi-domain import (['*'] + includeSession: true) even when no panel is open or only one tab is active` | Verified Failing |
| `BUG-COOKIE-02` | Critical | `apps/desktop/src/lib/bridge.ts:1767-1789,1927-1954`; `apps/desktop/src/components/CookieImport.tsx:18-34` | `BUG-COOKIE-02: CEF and local CDP bridge cookie importers default to full import (['*']) and report accurate distinct imported domain counts` | Verified Failing |
| `BUG-COOKIE-03` | High | `apps/desktop/src/components/CookieImport.tsx:97-209,243-364` | `BUG-COOKIE-03: CookieImport UI defaults to 1-click full multi-domain import (no active-host-only quick import and no 1,000-domain list truncation)` | Verified Failing |
| `BUG-COOKIE-04` | Critical | `apps/desktop/src-tauri/src/cookies/mod.rs:599,613,1230-1233,1289-1293` | `BUG-COOKIE-04: native Rust cookie importer has zero artificial 2,500-cookie or 1,000-domain caps on large multi-domain jars` | Verified Failing |
| `BUG-COOKIE-05` | High | `apps/hostd/src/browserPlugin.ts:168-170,251-276`; `apps/desktop/src-tauri/src/cookies/mod.rs:1343-1363`; `apps/desktop/src-tauri/src/cef_host.rs:2958-2995`; `plugins/pocket/ai-browser/cef/engine/src/ipc.rs:17` | `BUG-COOKIE-05: large full cookie jars (3,500+ cookies, >4 MB JSON) transfer cleanly over loopback bridge and chunked Rust/CEF HTTP transport` | Verified Failing |
| `BUG-COOKIE-06` | High | `apps/hostd/src/portal/cdpBrowser.ts:1212-1275` | `BUG-COOKIE-06: CdpSession.setCookies() isolates a single malformed cookie inside a 200-cookie batch without silent Network.setCookies miscounting or breaking browserContextId isolation` | Verified Failing |
| `BUG-COOKIE-07` | High | `apps/hostd/src/portal/cdpBrowser.ts:1212-1275`; `packages/protocol/src/index.ts:1246-1256` | `BUG-COOKIE-07: CdpSession.setCookies() and protocol schema preserve full attributes (httpOnly, secure, sameSite, session vs expires, path, host-only vs .domain, __Host-, __Secure-, partitionKey) and skip expired cookies` | Verified Failing |
| `BUG-COOKIE-08` | High | `apps/desktop/src-tauri/src/cookies/mod.rs:539,715,886-955`; `apps/desktop/src-tauri/src/cef_host.rs:2958-2984`; `plugins/pocket/ai-browser/cef/engine/src/engine.rs:1144-1189` | `BUG-COOKIE-08: native macOS WKHTTPCookieStore, Chromium/Firefox SQLite reader, and CEF CookieManager preserve SameSite, CHIPS partitionKey, and host-only/__Host- rules` | Verified Failing |
| `BUG-COOKIE-09` | Medium | `apps/hostd/src/aiBrowserEngine.ts:1960-1988`; `apps/hostd/src/portal/cdpBrowser.ts:1212-1275` | `BUG-COOKIE-09: repeated full imports are idempotent (overwrite updated values/expiries without duplicates, return distinct domain count, and work on newly opened spaces)` | Verified Failing |
| `BUG-COOKIE-10` | Critical | `apps/hostd/src/browserPlugin.ts:235-276,301-315`; `apps/hostd/src/aiBrowserEngine.ts:1960-1988` | `BUG-COOKIE-10: security isolation enforces 403 for agent import_cookies and scrubs plaintext cookie values from all errors and responses` | Verified Failing |
| `BUG-COOKIE-11` | Medium | `apps/desktop/src/lib/bridge.ts:1887-1889`; `apps/desktop/src-tauri/src/cookies/mod.rs:321-332,483-517` | `BUG-COOKIE-11: JSON cookie file import, WAL snapshot consistency retry, and Safari binarycookies import are supported without hard errors` | Verified Failing |
| `BUG-COOKIE-12` | Medium | `apps/desktop/src/lib/bridge.ts:1793-1840`; `apps/desktop/src-tauri/src/cookies/mod.rs:140-161,246-281` | `BUG-COOKIE-12: multi-profile & Chromium-family source discovery supports all browser families, custom Local State profiles, and accurate macOS Keychain service names` | Verified Failing |

---

## Detailed Full-Import Contract & Defect Findings

### BUG-COOKIE-01 (Critical): Desktop `importCookies()` filters to open tabs, fails when no panel is open, and drops session cookies by default

- **Location**: `apps/desktop/src/lib/bridge.ts:1887-1916`
- **Expected**: Calling `importCookies({ sourceId: "chrome:Default" })` runs a full multi-domain import (`domains: ["*"]`, `includeSession: true`) regardless of whether any browser panel is open or which domain is active.
- **Actual**: Queries `browser_list`, throws when no panel is open, restricts `domains` to open panel hostnames when panels exist, and defaults `includeSession` to `false`.

### BUG-COOKIE-02 (Critical): CEF & CDP bridge importers reject omitted `domains` and display `1 个站点` on wildcard full imports

- **Location**: `apps/desktop/src/lib/bridge.ts:1767-1789,1927-1954`; `apps/desktop/src/components/CookieImport.tsx:18-34`
- **Expected**: `importCookiesToCef()` and `injectCookiesToLocalCdpSpace()` default to `domains: ["*"]` + `includeSession: true`, and preserve the actual distinct site count returned by Rust (`1180`) so `describeImport()` renders `1180 个站点`.
- **Actual**: Both throw `"请先选择至少一个网站"` when `domains` is omitted, and hardcode `domains: ["*"]` in the returned `CookieImportResult`, causing `describeImport()` to display `（1 个站点）`.

### BUG-COOKIE-03 (High): `CookieImportDialog` gates behind per-domain picking, runs single-host quick import, and truncates non-CDP "all" to 1,000 domains

- **Location**: `apps/desktop/src/components/CookieImport.tsx:97-209,243-364`
- **Expected**: Selecting a browser profile triggers a 1-click full multi-domain import (`["*"]`) across every backend (WKWebView, CEF, and CDP).
- **Actual**: `quickImportHost()` passes only `[bare(currentHost)]`; selecting a browser opens a domain picker ("选网站") pre-checked only for `currentHost`; non-CDP "all" maps the 1,000-capped `domains` array instead of passing `["*"]`.

### BUG-COOKIE-04 (Critical): Native Rust cookie reader truncates full imports at 2,500 cookies and caps domain listing at 1,000

- **Location**: `apps/desktop/src-tauri/src/cookies/mod.rs:599,613,1230-1233,1289-1293`
- **Expected**: A full profile jar with 3,500+ cookies across 1,250+ domains (host-only, leading-dot, subdomains, `localhost`, IP hosts) imports every valid cookie without arbitrary truncation.
- **Actual**: `build_cdp_cookies_for_injection()` applies `const MAX_CDP_COOKIES: usize = 2500` + `.take(MAX_CDP_COOKIES)`, dropping all remaining cookies on both CEF and CDP paths; `domains()` applies `out.truncate(1000)`.

### BUG-COOKIE-05 (High): Unchunked HTTP transfers fail on large (>4 MB / >2 MB) full cookie jars

- **Location**: `apps/hostd/src/browserPlugin.ts:168-170,251-276`; `apps/desktop/src-tauri/src/cookies/mod.rs:1343-1363`; `apps/desktop/src-tauri/src/cef_host.rs:2958-2995`; `plugins/pocket/ai-browser/cef/engine/src/ipc.rs:17`
- **Expected**: Loopback `/v1/browser/local-import-cookies` accommodates large full-profile imports cleanly, and Rust importers (`cef_cookies_import`, `cookie_inject_cdp`) chunk cookie batches so large jars never trigger HTTP 413/400 body caps or single-request timeouts.
- **Actual**: `browserPlugin.ts` rejects bodies >4 MB with HTTP 400; `cef/engine/src/ipc.rs` rejects bodies >2 MB with HTTP 413; both Rust callers post the entire cookie vector in one unchunked request.

### BUG-COOKIE-06 (High): `CdpSession.setCookies()` `Network.setCookies` fallback miscounts rejected cookies and leaks across isolated `browserContextId`

- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1212-1275`
- **Expected**: When 1 malformed cookie inside a 200-cookie batch causes `Storage.setCookies` to fail, `setCookies()` isolates the bad entry within the same `browserContextId`, applies the 199 valid cookies, and returns `{ applied: 199, rejected: 1 }`.
- **Actual**: On `Storage.setCookies` failure, `setCookies()` calls `Network.setCookies` (which ignores `browserContextId` and resolves `{}` without throwing while silently dropping invalid entries), falsely adding `applied += slice.length` (`200`) and leaking cookies into the default context.

### BUG-COOKIE-07 (High): CDP cookie injector & protocol schema drop `partitionKey`, miscount expired cookies, and fail to sanitize prefix/SameSite invariants

- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1212-1275`; `packages/protocol/src/index.ts:1246-1256`
- **Expected**: All cookie attributes (`httpOnly`, `secure`, `sameSite`, session vs `expires` including `expires: 0` boundary, `path`, host-only vs `.domain`, `__Host-`, `__Secure-`, `partitionKey`) are preserved and normalized (`__Host-` enforces `secure: true`, `path: "/"`, no `domain`; `__Secure-` enforces `secure: true`; `SameSite=None` without `secure` omits `sameSite`; expired cookies are skipped and never counted as `applied`).
- **Actual**: Expired entries are forwarded and counted `applied`; invalid `__Host-` / `__Secure-` / `SameSite=None` combinations are forwarded unsanitized; `packages/protocol` omits `partitionKey`.

### BUG-COOKIE-08 (High): Native macOS WKWebView, SQLite reader, and CEF `CookieManager` drop `SameSite`, CHIPS `top_frame_site_key`, and host-only/`__Host-` semantics

- **Location**: `apps/desktop/src-tauri/src/cookies/mod.rs:539,715,886-955`; `apps/desktop/src-tauri/src/cef_host.rs:2958-2984`; `plugins/pocket/ai-browser/cef/engine/src/engine.rs:1144-1189`
- **Expected**: `build_ns_http_cookie()` preserves `SameSite`; Chromium SQLite queries read `top_frame_site_key` / `has_cross_site_ancestor`; CEF `import_cookies()` leaves `cef_cookie.domain` empty for host-only and `__Host-` cookies and flushes/confirms writes.
- **Actual**: `build_ns_http_cookie()` ignores `same_site`; `query()` ignores `top_frame_site_key`; CEF `engine.rs` unconditionally populates `cef_cookie.domain` and fires `mgr.set_cookie(..., None)` without confirmation or `flush_store`.

### BUG-COOKIE-09 (Medium): Repeated full imports omit distinct domain counts on `AiBrowserEngine` `import_cookies`

- **Location**: `apps/hostd/src/aiBrowserEngine.ts:1960-1988`; `apps/hostd/src/portal/cdpBrowser.ts:1212-1275`
- **Expected**: Running full import twice overwrites updated cookie values/expiries cleanly with zero duplicate entries and returns accurate distinct `domains` counts (`40` on pass 1, `50` on pass 2).
- **Actual**: `AiBrowserEngine` `import_cookies` omits distinct `domains` count from its structured reply.

### BUG-COOKIE-10 (Critical): Loopback cookie import error path echoes unredacted downstream error strings containing plaintext cookie values

- **Location**: `apps/hostd/src/browserPlugin.ts:235-276,301-315`; `apps/hostd/src/aiBrowserEngine.ts:1960-1988`
- **Expected**: Agent-facing `POST /v1/browser/act` (`op: "import_cookies"`) remains strictly `403 Forbidden`, and any error returned from `/v1/browser/local-import-cookies` scrubs plaintext cookie values so secrets never leak into HTTP responses, logs, or telemetry.
- **Actual**: `browserPlugin.ts:309-314` returns raw `err.message` directly in the JSON response without redacting cookie values.

### BUG-COOKIE-11 (Medium): JSON file import, WAL snapshot consistency retry, and Safari `Cookies.binarycookies` support are missing

- **Location**: `apps/desktop/src/lib/bridge.ts:1887-1889`; `apps/desktop/src-tauri/src/cookies/mod.rs:321-332,483-517`
- **Expected**: `importCookies({ file: true })` invokes the native JSON cookie file import command (`cookie_import_file` or `cookie_import`) to import a JSON cookie array file; `copy_db()` checks before/after file metadata and retries if the source browser updates `-wal` mid-copy; macOS Safari `Cookies.binarycookies` can be parsed with graceful Full Disk Access guidance on `EPERM`.
- **Actual**: `bridge.ts:1888` throws `"暂不支持从文件导入 Cookie"`; `copy_db()` copies once without consistency checks; Safari is hardcoded `importable: false`.

### BUG-COOKIE-12 (Medium): Browser family type union, Helium macOS Keychain name, and `Local State` custom profile discovery are incomplete

- **Location**: `apps/desktop/src/lib/bridge.ts:1793-1840`; `apps/desktop/src-tauri/src/cookies/mod.rs:140-161,246-281`
- **Expected**: `bridge.ts` `CookieBrowser` includes `firefox` and all Chromium-family browsers supported by Rust; Helium uses `"Helium Storage Key"`; `profiles()` discovers custom profile directories listed in `Local State` `info_cache`.
- **Actual**: `CookieBrowser` omits `firefox`, `comet`, `helium`, etc.; Helium uses `"Helium Safe Storage"`; `profiles()` filters strictly to `Default` and `Profile *`.
