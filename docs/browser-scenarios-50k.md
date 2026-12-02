# 50,000-Scenario Deterministic Browser Simulation Suite

Executable suite: `tests/simulation/browser-scenarios-50k.test.ts`

## Overview

This Layer 5 simulation suite executes **50,000 deterministic stateful input->output scenarios** (**583,000+ stateful steps** when all 5 harnesses are active) against real production browser modules with zero live network calls, zero real-agent interaction, and zero unseeded randomness.

- **PRNG**: Deterministic Mulberry32 seeded from `SIM_SEED` (default `20261202`), with per-harness and per-iteration seed mixing so every scenario is independently reproducible.
- **Diagnostic format**: Every assertion emits `seed=<n> harness=<id> iter=<i> step=<k>: <detail> | input=... | expected=... | actual=...`.
- **Self-contained runner compatibility**: Registers `node:module` `registerHooks` (using `typescript` resolved via `apps/desktop/package.json` when installed, with native `stripTypeScriptTypes` fallback for fresh worktrees without `node_modules`) so the suite executes cleanly via plain `node --test` from the repository root and is auto-discovered by `pnpm verify:nightly`.

### Commands

```sh
# Run all 5 harnesses from repository root (default seed 20261202)
node --test tests/simulation/browser-scenarios-50k.test.ts

# Reproduce any specific seed
SIM_SEED=20261202 node --test tests/simulation/browser-scenarios-50k.test.ts

# Verify hygiene compliance (0 leaks, 0 unseeded randomness violations)
pnpm verify:hygiene
```

---

## Harness Matrix (Baseline on `fe63b16`)

| Harness | Target Production Modules | Scenarios | Stateful Steps (`SIM_SEED=20261202`) | Runtime on `fe63b16` | Baseline Status on `fe63b16` |
|---|---|---:|---:|---:|---|
| `SCEN-MARKUP-10K` | `apps/desktop/src/lib/browserMarkup.ts` | 10,000 | 110,301 | ~349 ms | PASS |
| `SCEN-ANNOT-10K` | `apps/desktop/src/lib/browserAnnotations.ts` | 10,000 | 175,922 | ~963 ms | PASS |
| `SCEN-COOKIE-10K` | `apps/hostd/src/portal/cdpBrowser.ts`, `apps/hostd/src/aiBrowserEngine.ts`, `apps/desktop/src/lib/bridge.ts`, `apps/desktop/src/components/CookieImport.tsx`, `packages/protocol/src/index.ts` | 10,000 | 137,004 (139,603 cookies) | ~655 ms | PASS |
| `SCEN-UX-10K` | `apps/desktop/src/lib/browserUx.ts` | 10,000 | 90,000 | ~216 ms | PASS |
| `SCEN-UA-RECOVERY-10K` | `apps/desktop/src/lib/browserUx.ts`, `apps/desktop/src/lib/browserSpaces.ts` | 10,000 (`5a`) + 20 hydrate (`5b`) + 10,000 (`5c`+`5d`) | 70,000+ (when green) | ~8 ms (red fail-fast) | FAIL RED (failing-first for Phase 2) |
| **Total** | **6 production modules + protocol contract** | **50,000+** | **583,227+** | **~2.19 s** (budget: < 8 s) | **4 PASS / 1 RED** |

---

## Harness Specifications & Verified Invariants

### 1. `SCEN-MARKUP-10K` — 10,000 7-Tool Screenshot Markup User Sessions
- **State Machine Inputs**: 8-14 randomized stateful actions per session across all 7 tools (`pen`, `highlight`, `arrow`, `rect`, `ellipse`, `text`, `eraser`), randomized stroke colors/widths/font sizes, viewports (`320x240` to `2560x1600`), HiDPI scales (`0`, `-1`, `NaN`, `0.5`, `1`, `1.5`, `2`, `3`, `4`, `5.5`), wrong-pointer and `NaN` pointer events, degenerate zero-size drags, IME composing `Enter`, text commit/cancel, eraser click/drag against guaranteed shape geometry vs empty canvas, `undoSession` / `redoSession` (direct and cross-platform keyboard shortcuts), `clearSession`, `cancelGesture`, `scaleShape`, `renderShapes`, and `selectDownscaledExport`.
- **Verified Invariants**:
  - Differential reference model verifies exact shape ID list, undo stack depth, redo stack depth, `canUndoSession`, and `canRedoSession` on every step.
  - Degenerate zero-size shapes and empty-space erases NEVER append shapes or clear the redo stack.
  - `cancelGesture` and mid-gesture `undoSession` preserve document history and restore visible shapes.
  - Overlapping shapes resolve topmost-first via `findTopmostHitShape`; arrow head wings match `arrowHeadLength(width)`.
  - `renderShapes` maintains balanced `save()`/`restore()` calls.
  - `computeCanvasDimensions` and `selectDownscaledExport` enforce `width * height <= maxPixels`, `byteLength > 0`, exact base64 padding calculation via `estimateBase64Bytes`, and selection of the first downscale step fitting `maxBytes`.

### 2. `SCEN-ANNOT-10K` — 10,000 DOM Element Grab + Numbered Pin Annotation Journeys
- **State Machine Inputs**: Multi-tab (`pageA`, `pageB`) sessions with secret-bearing URLs (`?token=...&code=...&api_key=...#frag`), unsafe URL schemes (`javascript:`, `data:`, `vbscript:`, `blob:`), fixed and static DOM targets, nested React component paths, disallowed/sensitive DOM attributes, Grab/Annotate mode transitions (`toggle`, `picked`, `contextMenu`, `c`, `s`, `Escape`, `commit-annotation`), store saturation up to and past `annotationsMaxPerPage` (20), comment/intent/image edits, arbitrary middle-pin deletion, signed viewport scroll/resize bridge payloads, query/hash navigation, Markdown prompt export (single-page and multi-page, with and without diagnostics), `formatGrabContext`, `removeDeliveredAnnotations`, and `clearPageAnnotations`.
- **Verified Invariants**:
  - `sanitizeAnnotationUrl` strips all query/hash secrets, is idempotent, and rejects unsafe schemes.
  - `sanitizeElementGrabPayload` strips disallowed attributes (`onclick`, `data-*`) and redacts sensitive attribute values to `[redacted]`.
  - Strict multi-tab isolation: every `pageA` add/edit/delete/deliver/clear operation leaves `pageB` byte-for-byte identical.
  - Pin numbering from `buildAnnotationPinMarkers` is strictly 1-based contiguous (`1..N`) with zero gaps or duplicates before and after middle deletions and delivery removals.
  - `resolveAnnotationAnchor` clamps popover coordinates inside `[12, max(12, width - 12)] x [12, max(12, height - 12)]` across scrolled and resized viewports; fixed elements do not shift on scroll.
  - `formatAnnotationsMarkdown` and `formatGrabContext` preserve all comments, selectors, and intents while leaking zero secret query values.

### 3. `SCEN-COOKIE-10K` — 10,000 Full Multi-Domain Cookie Import Scenarios
- **State Machine Inputs**: Realistic multi-domain cookie jars (`1..80` distinct domains per scenario, with periodic `>200`-cookie multi-chunk bursts crossing `CHUNK = 200`), subdomains, printable Unicode/special-character values, expired vs session (`expires: undefined` or `0`) vs persistent cookies, `SameSite` (`Strict`/`Lax`/`None`), `Secure`/`HttpOnly`, RFC 6265bis `__Host-` and `__Secure-` prefixes, CHIPS `partitionKey`, duplicate keys across paths, injected malformed/control-char cookies for Chromium batch rejection, and bridge full-import requests (`importCookies`, `importCookiesToCef`, `injectCookiesToLocalCdpSpace`, JSON file import).
- **Verified Invariants**:
  - Real `CdpSession.setCookies` binary-splits failing `Storage.setCookies` batches so single malformed cookies NEVER abort the import or drop unrelated domains.
  - Exact accounting on every scenario: `applied + rejected + expired === inputCookies.length`, and `domains === expectedValidDomains.size` (zero silent domain drops).
  - Strict `browserContextId` isolation: zero fallback to `Network.setCookies`/`Network.setCookie` and zero leakage into sibling or default cookie jars.
  - `scrubCookieValuesFromText` redacts plaintext and URI-encoded cookie values from error strings.
  - `bridge.ts` normalizes omitted/empty/whitespace `domains` to `["*"]` with `includeSession: true` by default and preserves accurate `domainCount` on wildcard full imports.
  - `describeImport` (`CookieImport.tsx`) produces exact Chinese summary text matching `imported`, `domainCount`, `skipped`, and warning note counts.

### 4. `SCEN-UX-10K` — 10,000 Browser UX & Shortcut State-Machine Scenarios
- **State Machine Inputs**: Randomized inputs across all 8 sections of `apps/desktop/src/lib/browserUx.ts`: address normalization across all 4 search engines (`bing`, `google`, `baidu`, `duckduckgo`), unsafe schemes, `localhost`, RFC 5737 documentation IPv4s, bare hostnames, and search phrases; `BrowserHistory` visit recording, deduplication, search, day grouping, remove+undo, and range clearing; `rankOmniboxSuggestions`; `FindInPage` debounce, stale request/generation dropping, clamping, key actions, and close reset; `stepZoomFactor` ladder and `[0.25, 5]` bounds; `VIEWPORT_PRESETS` and per-origin `SiteColorScheme` isolation; `stepToolbarOverflow` hysteresis under `+-2px` jitter; `classifyBrowserLoadFailure` + monotonic `nextLoadRetryDelayMs` bounds; cross-platform (`darwin`/`win32`/`linux`) `matchBrowserShortcut`.
- **Verified Invariants**:
  - Unsafe schemes (`javascript:`, `data:`, `vbscript:`, `blob:`, `chrome:`) NEVER resolve to `kind: "navigate"`.
  - Omnibox suggestions strictly enforce `open-tab > history > navigate > search`, URL deduplication, `about:blank` filtering, and `limit` bounding.
  - `FindInPage` drops stale `requestId`, stale `guestGeneration`, and post-close results.
  - `stepToolbarOverflow` exhibits zero flip-flop oscillation across 6 consecutive `+-2px` jitter frames after collapsing, then cleanly restores once headroom meets `restoreThreshold`.
  - `matchBrowserShortcut` suppresses all shortcuts inside editable targets and suppresses grab/annotate shortcuts while `markupActive: true` or during non-collapsed text selections.

### 5. `SCEN-UA-RECOVERY-10K` — 10,000 Legacy-UA Downgrade Recovery & Bookmark Anti-Poisoning Scenarios (Phase 2 Contract)
Pinned Phase 2 contracts tested failing-first against `fe63b16`:

1. **`apps/desktop/src/lib/browserUx.ts` (`5a`, 10,000 scenarios)**:
   - `isLegacyUaDowngradeUrl(rawUrl: string): boolean`
   - `recoverLegacyUaDowngradeUrl(rawUrl: string): string | null`
   - `resolveDowngradeRecoveryAction(input: { currentUrl: string; previousUrl?: string | null; attemptCount: number; maxAttempts?: number }): { action: "recover" | "none"; targetUrl?: string; clearHttpCache: boolean; nextAttemptCount: number }`
   - Verifies known Bilibili downgrade bounce URLs (`https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html`, mixed case, query/hash, `http://`) recover to `https://www.bilibili.com/`; generic `/unsupported-browser` and `/low-version` URLs with `?redirect=`/`?from=`/`?return_url=` recover to valid `http(s)` targets (never `javascript:`); normal modern URLs on the same hosts never false-positive; and `resolveDowngradeRecoveryAction` recovers with `clearHttpCache: true` within `maxAttempts` then halts (`action: "none"`, `clearHttpCache: false`) to make redirect loops impossible.
2. **`apps/desktop/src/lib/browserSpaces.ts` (`5b`, `5c`, `5d`)**:
   - `5b` (`loadInitial` hydration, 20 fresh poisoned `localStorage` snapshots): sanitizes poisoned downgrade URLs in both `spaces[*].tabs[*].url` (recovering to `https://www.bilibili.com/`) and `bookmarks`, while keeping clean tabs and bookmarks intact.
   - `5c` (`updateBrowserTab` anti-poisoning, 5,000 scenarios): refuses to insert legacy-UA downgrade URLs into `bookmarks` and protects existing clean bookmarks from displacement.
   - `5d` (`updateBrowserTab` delayed title hydration, 5,000 scenarios): when a real page `title` arrives after an initial `{ url }` update, replaces the raw-URL bookmark label with the real page title.

#### Red Failure Proof Recorded on `fe63b16`
- `5a`: `AssertionError: seed=20261202 harness=SCEN-UA-RECOVERY-10K iter=0 step=contract: missing Phase 2 export browserUx.isLegacyUaDowngradeUrl` (`actual: 'undefined'`, `expected: 'function'`).
- `5b`: `AssertionError: seed=20261202 harness=SCEN-UA-RECOVERY-10K iter=0 step=hydrate-tabs: loadInitial failed to sanitize poisoned downgrade URL in saved tabs`.
- `5c`: `AssertionError: seed=20261202 harness=SCEN-UA-RECOVERY-10K iter=0 step=bookmark-reject: updateBrowserTab inserted legacy-UA downgrade URL into bookmarks`.
- `5d`: `AssertionError: seed=20261202 harness=SCEN-UA-RECOVERY-10K iter=0 step=bookmark-title: delayed title update did not replace raw-URL bookmark label` (`expected: 'Bilibili Video Title #0'`, `actual: 'https://www.bilibili.com/video/BV1title00000'`).
