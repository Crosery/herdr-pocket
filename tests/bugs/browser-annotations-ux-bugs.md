# Built-In Browser Annotations & UX Parity Bug Ledger (`apps/desktop/src/lib/**`)

Executable failing-first TDD specifications for built-in browser element grabbing, DOM design-feedback annotations, numbered pin marker syncing, viewport anchoring, Markdown/agent serialization, and browser UX parity.

All tests in [`tests/bugs/browser-annotations-ux-bugs.test.ts`](./browser-annotations-ux-bugs.test.ts) assert the **required production behavior** against two pure-TypeScript modules:

- `apps/desktop/src/lib/browserAnnotations.ts`
- `apps/desktop/src/lib/browserUx.ts`

Every case currently fails strictly on `AssertionError [ERR_ASSERTION]` until these modules and their desktop UI bindings are implemented.

## Reproduction Command

Run standalone from the repository root (zero external loader required):

```sh
node --test tests/bugs/browser-annotations-ux-bugs.test.ts
```

## Summary

| Bug ID | Area | Target Module | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-BA-001` | DOM Payload Bounds | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-001: enforces exact truncation bounds for every extracted DOM text, path, HTML, and array field` | Verified Failing |
| `BUG-BA-002` | URL & Secret Sanitization | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-002: strips URL query/hash, blocks unsafe schemes, redacts sensitive values, and keeps safe + aria-* attributes` | Verified Failing |
| `BUG-BA-003` | Per-Page Annotation Store | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-003: supports add, edit, delete, clear per browserPageId while enforcing 20/page and 2000-char limits` | Verified Failing |
| `BUG-BA-004` | Attachments & Delivery | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-004: preserves/updates image attachments on edit and removes delivered annotations atomically` | Verified Failing |
| `BUG-BA-005` | Popover Anchor Geometry | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-005: resolves best popover side (bottom/top/right/left), clamps 12px margins, and scales across container/viewport ratio` | Verified Failing |
| `BUG-BA-006` | Scroll / Fixed / Bridge | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-006: tracks isFixed vs scrolled rectPage vs live target rect and rejects malformed or wrong-token viewport messages` | Verified Failing |
| `BUG-BA-007` | Numbered Pin Markers | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-007: filters markers by URL ignoring query/hash, caps <= 50, maps 0..N-1 -> 1..N, and tears down on navigation/close` | Verified Failing |
| `BUG-BA-008` | Markdown Export | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-008: formats compact vs diagnostic Markdown, groups multi-page annotations, and safely escapes backticks in HTML/selectors` | Verified Failing |
| `BUG-BA-009` | Grab Context & Modes | `apps/desktop/src/lib/browserAnnotations.ts` | `BUG-BA-009: formats plain-text Grab context and handles copy vs annotate transitions and C/S/Escape shortcuts` | Verified Failing |
| `BUG-BUX-001` | Find in Page | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-001: Find-in-page handles debounce, match counters, stale requestId filtering, and Enter/Shift+Enter/Escape` | Verified Failing |
| `BUG-BUX-002` | Page Zoom | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-002: Zoom levels clamp [25%, 500%], step monotonically, reset cleanly, and format badge percentages` | Verified Failing |
| `BUG-BUX-003` | Viewport & Color Scheme | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-003: Viewport presets match exact dimensions (mobile-s..desktop + default) and per-site color scheme handles match/light/dark` | Verified Failing |
| `BUG-BUX-004` | Browser History Store | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-004: History store deduplicates, searches, groups Today/Yesterday/Older, supports remove+undo, and clears by time range` | Verified Failing |
| `BUG-BUX-005` | Omnibox Ranking | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-005: Omnibox normalizes URLs/searches safely and ranks open tabs above history without duplicates` | Verified Failing |
| `BUG-BUX-006` | Toolbar Overflow | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-006: Responsive toolbar overflow collapses when narrow and applies hysteresis to prevent restore oscillation` | Verified Failing |
| `BUG-BUX-007` | Load-Error Recovery | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-007: Classifies load errors accurately (dev server, DNS, refused, offline, timeout, cert) and computes retry backoff` | Verified Failing |
| `BUG-BUX-008` | Keyboard Shortcuts | `apps/desktop/src/lib/browserUx.ts` | `BUG-BUX-008: Keyboard shortcut matcher respects macOS vs Win/Linux bindings, editable suppression, and Mod+C selection guard` | Verified Failing |

---

## Exported Contract 1: `apps/desktop/src/lib/browserAnnotations.ts`

Pure TypeScript module (zero React or DOM globals required at import time).

### Constants

```ts
export const ANNOTATION_LIMITS = {
  textSnippetMaxLength: 200,
  nearbyTextEntryMaxLength: 200,
  nearbyTextMaxEntries: 10,
  htmlSnippetMaxLength: 4096,
  ancestorPathMaxEntries: 10,
  nearbyElementsMaxEntries: 6,
  nearbyElementMaxLength: 160,
  selectorMaxLength: 700,
  pathMaxLength: 900,
  cssClassesMaxLength: 500,
  selectedTextMaxLength: 500,
  sourceFileMaxLength: 500,
  reactComponentsMaxLength: 500,
  annotationCommentMaxLength: 2000,
  annotationsMaxPerPage: 20,
  markersMaxPerPage: 50,
  screenshotMaxBytes: 2_097_152,
} as const;

export const ANNOTATION_INTENTS = ["change", "question"] as const;
export const ANNOTATION_VIEWPORT_BRIDGE_PREFIX = "__pocket_annotation_viewport__:";
```

### 1. Payload Sanitization (`BUG-BA-001`, `BUG-BA-002`)

- `sanitizeAnnotationUrl(rawUrl: string): string`
  - Accepts `http:`, `https:`, `file:`, and exact `"about:blank"`.
  - Strips `search` (`?...`) and `hash` (`#...`) from `http:`, `https:`, and `file:` URLs.
  - Returns `""` for `javascript:`, `data:`, `blob:`, `about:srcdoc`, malformed URLs, or non-strings.
- `sanitizeElementGrabPayload(raw: unknown): ElementGrabPayload | null`
  - Returns `null` when `raw` is not an object or lacks valid `page`/`target` objects.
  - Normalizes non-finite numbers (`NaN`, `Infinity`) to `0` and clamps rect `width`/`height` to `>= 0`.
  - Truncates every string/array field so its length never exceeds the exact limits in `ANNOTATION_LIMITS`.
  - Attribute allowlist (normalized to lowercase keys): `id`, `class`, `name`, `type`, `role`, `href`, `src`, `alt`, `title`, `placeholder`, `for`, `action`, `method`, plus any `aria-*`. All other attributes (`data-*`, `authorization`, `onclick`, etc.) are dropped.
  - Sensitive value redaction: if a kept attribute's value (case-insensitive) contains any of `access_token`, `auth_token`, `api_key`, `apikey`, `client_secret`, `oauth_state`, `x-amz-`, `session_id`, `sessionid`, `csrf`, `secret`, `password`, `passwd`, `authorization`, or `token`, replace the value with `"[redacted]"`.
  - Non-redacted `href`, `src`, and `action` values are passed through `sanitizeAnnotationUrl`.
  - Strips `screenshot` to `null` if `dataUrl` is not `data:image/png;base64,...` or decoded bytes exceed `screenshotMaxBytes` (2 MiB).

### 2. Per-Page Annotation Store (`BUG-BA-003`, `BUG-BA-004`)

Pure immutable reducers over `{ byPageId: Record<string, BrowserAnnotation[]> }`:

- `createAnnotationStoreState()`
- `getPageAnnotations(state, browserPageId)`
- `isPageAnnotationLimitReached(state, browserPageId)` (`>= 20`)
- `addPageAnnotation(state, input)` -> `{ state, ok, reason?, annotation? }`:
  - Trims `comment`; empty/whitespace returns `{ state, ok: false, reason: "empty-comment" }`.
  - Enforces `annotationsMaxPerPage = 20`; at cap returns `{ state, ok: false, reason: "limit-reached" }`.
  - Clamps `comment` to `2000` chars; strips `payload.screenshot` to `null`; stores shallow copy of `imagePaths` (default `[]`).
- `updatePageAnnotation(state, browserPageId, annotationId, patch)`:
  - Immutable update; ignores whitespace-only `patch.comment`; clamps `patch.comment` to `2000` chars; preserves existing `imagePaths` when `patch.imagePaths` is `undefined`; replaces `imagePaths` when provided; no-op for unknown IDs.
- `deletePageAnnotation(state, browserPageId, annotationId)`
- `clearPageAnnotations(state, browserPageId)`
- `removeDeliveredAnnotations(state, browserPageId, deliveredIds)`: atomically removes only IDs in `deliveredIds`.

### 3. Viewport Anchoring & Bridge Parsing (`BUG-BA-005`, `BUG-BA-006`)

- `isValidViewportBridgeToken(token: unknown): boolean` — matches `/^[a-zA-Z0-9_-]{16,80}$/`.
- `parseAnnotationViewportMessage(message: unknown, expectedToken: string)` — validates prefix `${ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${expectedToken}:`, parses JSON safely, validates finite `scrollX`/`scrollY`, optional positive `viewportWidth`, and optional finite non-negative `target` rect (`x`, `y`, `width >= 0`, `height >= 0`). Returns `null` on wrong token, wrong prefix, or malformed JSON; drops invalid `target`.
- `mergeOverlayViewportState(prev, next)` — increments `version` only when values change (or from `0` to `1` on first report); returns `prev` by reference when unchanged.
- `resolveTargetViewportRect(payload, viewport)` — prefers live `viewport.target`; else `payload.target.rectViewport` when `isFixed`; else `rectPage - scroll` using `payload.page.scrollX/Y` at `version === 0` or `viewport.scrollX/Y` at `version > 0`.
- `resolveAnnotationAnchor({ payload, containerRect, webviewRect, viewport, popoverHeight?, popoverWidth? })` — scales target by `webviewRect.width / effectiveViewportWidth`, picks first side in `["bottom", "top", "right", "left"]` whose space `>= popoverExtent + 22` (defaults `popoverHeight = 240`, `popoverWidth = 352`), falls back to `bottom >= top ? "bottom" : "top"`, and clamps `(x, y)` inside `[12, max(12, containerSize - 12)]`.

### 4. Numbered Pin Marker Sync (`BUG-BA-007`)

- `urlsMatchIgnoringQueryAndHash(a: string, b: string): boolean`
- `buildAnnotationPinMarkers(annotations, currentDocumentUrl)` — returns `[]` for `null`/empty URL; filters to matching URLs ignoring query/hash; caps at `50`; emits `{ id, index: 0..N-1, badge: 1..N, isFixed, rectPage, rectViewport }`.
- `buildAnnotationMarkerBridgePayload({ annotations, currentDocumentUrl, pendingPayload, surfaceActive, token })` — sets `emitViewport = pendingPayload !== null`, `enabled = surfaceActive && (emitViewport || markers.length > 0)`, optional `selectionId = pendingPayload?.page.capturedAt`.

### 5. Serializers & Grab Mode State Machine (`BUG-BA-008`, `BUG-BA-009`)

- `formatAnnotationsMarkdown(annotations, { includeDiagnostics = false }?)`:
  - Returns `""` for empty list.
  - Groups by `payload.page.sanitizedUrl` (single page: `## Design Feedback: <path>` + `**URL:** <sanitizedUrl>`; multi-page: top `## Design Feedback across pages` + per-page `## Design Feedback: <path>` + `**URL:** <sanitizedUrl>` sections), maintaining sequential `### 1.`, `### 2.`, ... headers (`<reactComponents> <tagName> "<accessibleName|textSnippet>"`).
  - Compact per-annotation fields: `**Intent:** <intent>`, `**Selector:** <inlineCode(selector)>`, optional `**Source:** <sourceFile>`, `**Selected text:** "<selectedText>"` (or `**Text:** "<textSnippet>"` when no `selectedText`), `**Feedback:** <normalizedComment>`, and optional `**Images (open these files):**` bullet list of `imagePaths`.
  - Inline code wraps strings with `maxBacktickRun + 1` backticks (padding with spaces only when value starts or ends with a backtick).
  - Normalizes internal whitespace in comment text.
  - `includeDiagnostics: true` appends `**Browser tab id:** <browserPageId>`, `**Viewport:** <W>x<H>`, `**Location:** <inlineCode(elementPath)>`, `**React:** <reactComponents>`, `**Bounds:** x=<x>, y=<y>, <w>x<h>`, `**Classes:** <inlineCode(cssClasses)>`, `**Nearby text:**`, `**Nearby elements:**`, non-default `**Computed styles:**` as kebab-case bullets (e.g. `- display: flex`, `lineHeight` -> `- line-height: ...`, `backgroundColor` -> `- background: ...`; omitting `auto`, `normal`, `position: static`, `display: inline`, `background: rgba(0, 0, 0, 0)`), `**Full DOM path:** <inlineCode(fullPath)>`, and `**HTML:**` fenced with `Math.max(4, maxBacktickRun + 1)` backticks.
- `formatGrabContext(payload)` — plain-text agent context (`Attached browser context from <url>`, `Selected element:`, `Accessible name:`, `Role:`, `Selector:`, `Source:`, `React:`, `Dimensions:`, `Text content:`, `Nearby context:`, `Computed styles:`, `HTML:`, `Ancestor path:`, `Full DOM path:`).
- `createGrabModeState()` & `transitionGrabMode(state, action)`:
  - Handles `toggle`, `picked` (`viaContextMenu`), `shortcut` (`c`/`s`/`Escape` + optional `hoveredPayload`), `commit-annotation`, `cancel-annotation`, `error`, and `reset`.
  - `c`/`s` shortcuts fire only in `copy` intent (never in `annotate` intent).
  - `Escape` cancels open `pendingAnnotation` and re-arms first; a second `Escape` disarms to `idle`.

---

## Exported Contract 2: `apps/desktop/src/lib/browserUx.ts`

Pure TypeScript module for browser chrome UX parity.

### 1. Find in Page (`BUG-BUX-001`)

- `FIND_IN_PAGE_DEBOUNCE_MS = 200`
- `createFindInPageState(guestGeneration = 0)`
- `openFindInPage(state)`, `setFindQuery(state, query)`, `commitDebouncedFindQuery(state, requestId)`, `applyFindInPageResult(state, { requestId, activeMatch, totalMatches, guestGeneration? })`, `handleFindKeyAction(state, { key, shiftKey? })`, `closeFindInPage(state)`, `formatFindMatchCounter(state)`.
- Ignores results with stale `requestId` or mismatched `guestGeneration`; returns `"No matches"` at `0` matches and `"${activeMatch} of ${totalMatches}"` when `totalMatches > 0`; `Enter` -> `"next"`, `Shift+Enter` -> `"prev"`, `Escape` -> `"close"` & clear.

### 2. Zoom Controls (`BUG-BUX-002`)

- `BROWSER_ZOOM_LEVELS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]`
- `clampZoomFactor(factor)` (`[0.25, 5]`, non-finite -> `1`)
- `stepZoomFactor(current, "in" | "out" | "reset")`
- `formatZoomBadge(factor)` -> `"${Math.round(clampZoomFactor(factor) * 100)}%"`.

### 3. Viewport Presets & Per-Site Color Scheme (`BUG-BUX-003`)

- `VIEWPORT_PRESETS`: `mobile-s` (`320×568`), `mobile-m` (`375×667`), `mobile-l` (`425×812`), `tablet` (`768×1024`), `laptop` (`1024×768`), `laptop-l` (`1440×900`), `desktop` (`1920×1080`).
- `resolveViewportPreset(presetId)` (`"default"` / `null` / unknown -> `null`).
- `formatViewportSizeBadge({ width, height })` -> `"${width} × ${height}"`.
- `normalizeSiteColorScheme(value)` -> `"match" | "light" | "dark"`.
- `setSiteColorScheme(map, siteOrigin, scheme)` (setting `"match"` removes the key) and `getSiteColorScheme(map, siteOrigin)`.

### 4. Browser History Store (`BUG-BUX-004`)

- `createBrowserHistoryState(initial?)`
- `recordHistoryVisit(state, visit, maxEntries = 500)` — skips `about:blank` / invalid URLs, deduplicates by URL, increments `visitCount`, moves newest to front.
- `searchHistoryEntries(state, query)` — case-insensitive match on `title` or `url`.
- `groupHistoryEntriesByDay(entries, nowMs, tzOffsetMinutes = 0)` — groups into non-empty `"today"`, `"yesterday"`, `"older"` buckets.
- `removeHistoryEntry(state, url)` & `undoRemoveHistoryEntry(state)`.
- `clearHistoryRange(state, "last-hour" | "today" | "all", nowMs, tzOffsetMinutes = 0)`.

### 5. Omnibox Ranking (`BUG-BUX-005`)

- `normalizeBrowserAddress(input, searchEngine = "bing")` — normalizes `localhost`/`127.*` to `http://`, domains to `https://`, search queries to search URLs (`bing`/`google`/`baidu`/`duckduckgo`), never returns `"navigate"` for `javascript:`/`data:`.
- `rankOmniboxSuggestions({ query, openTabs, history, searchEngine?, limit = 8 })` — ranks matching open tabs ahead of history, deduplicates by URL, includes primary navigate/search suggestion.

### 6. Responsive Toolbar Overflow (`BUG-BUX-006`)

- `TOOLBAR_MIN_ADDRESS_WIDTH = 120`
- `DEFAULT_TOOLBAR_OVERFLOW_STAGES = ["import-label", "import", "external", "devtools", "draw", "grab", "annotate"]`
- `createToolbarOverflowState()`, `stepToolbarOverflow(state, { addressWidth, overflow }, stages?)`, `getCollapsedToolbarStages(state, stages?)`.
- Records reclaimed width after each collapse step and only restores `level - 1` when `addressWidth - 120 >= measuredWidths[level - 1]` (preventing collapse/restore oscillation).

### 7. Load-Error Classification & Backoff (`BUG-BUX-007`)

- `LOAD_RETRY_BACKOFF_MS = [1000, 1000, 2000, 3000, 5000]`
- `nextLoadRetryDelayMs(attemptIndex)` (clamps `[0, 4]` -> `1000..5000`).
- `classifyBrowserLoadFailure({ errorCode?, errorDescription?, url? })` -> `{ kind, autoRetryable, canProceedUnsafe, host }` covering `dev-server-not-running`, `connection-refused`, `dns-not-found`, `offline`, `timeout`, `connection-reset`, `certificate-error`, `blocked`, `guest-crashed`, and `unknown`.

### 8. Browser Keyboard Shortcut Matcher (`BUG-BUX-008`)

- `matchBrowserShortcut(event, platform)`:
  - `Mod` = `metaKey && !ctrlKey` on `"darwin"`, `ctrlKey && !metaKey` on `"win32" | "linux"`.
  - Returns `null` when `isEditableTarget === true`.
  - Returns exact `"browser.*"` command IDs:
    - `Mod+L` -> `"browser.focusAddressBar"`
    - `Mod+F` -> `"browser.find"`
    - `Mod+R` -> `"browser.reload"`
    - `Mod+Shift+R` -> `"browser.hardReload"`
    - `Mod+[` / `Mod+ArrowLeft` (macOS) or `Alt+ArrowLeft` (Win/Linux) -> `"browser.back"`
    - `Mod+]` / `Mod+ArrowRight` (macOS) or `Alt+ArrowRight` (Win/Linux) -> `"browser.forward"`
    - `Mod+Y` (macOS) or `Mod+H` (Win/Linux) -> `"browser.showHistory"`
    - `Mod+=` / `Mod++` -> `"browser.zoomIn"`, `Mod+-` -> `"browser.zoomOut"`, `Mod+0` -> `"browser.zoomReset"`
    - `Mod+C` -> `"browser.grabElement"` (suppressed on `hasNonCollapsedSelection`, `repeat`, or `markupActive`)
    - `Mod+Shift+C` (macOS) or `Alt+Shift+N` (Win/Linux) -> `"browser.annotateElement"` (suppressed on `repeat` or `markupActive`)
