# Browser Spaces Hub Layout & Visual Parity Bug Ledger (`apps/desktop/src/**`)

Executable failing-first TDD regressions reproducing the visual layout, containment, sparse-grid proportion, theme-token color bleed, blank-tab preview, and header alignment defects in `BrowserSpacesHub`.

All tests in [`tests/bugs/browser-spaces-hub-layout-bugs.test.ts`](./browser-spaces-hub-layout-bugs.test.ts) combine:

- Real React SSR rendering of `<BrowserSpacesHub />` (`react-dom/server` `renderToStaticMarkup` wrapped in `<ToastProvider>`).
- Deterministic CSS cascade, WebKit/Blink UA `<button>` flexbox geometry, responsive `@media` grid-track evaluation, and theme-token color resolution against `apps/desktop/src/styles/browser-hub.css` and `apps/desktop/src/styles/tokens.css`.

Every case currently fails strictly on `AssertionError [ERR_ASSERTION]` on unmodified commit `fe63b16`.

## Reproduction Command

Run standalone from the repository root (zero external loader required):

```sh
node --test tests/bugs/browser-spaces-hub-layout-bugs.test.ts
```

## Summary

| Bug ID | Area | Target Files | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-HUB-LAY-001a` | Thumbnail & Footer Collapse | `apps/desktop/src/styles/browser-hub.css` | `BUG-HUB-LAY-001a: flex-column <button> card wrappers and .ego-hub-card-ring must stretch to 100% column width so thumbnails never collapse to ~58%` | Verified Failing |
| `BUG-HUB-LAY-001b` | Detached Quick Actions | `apps/desktop/src/styles/browser-hub.css`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | `BUG-HUB-LAY-001b: [分屏] and [删除] quick actions must stay visually contained inside the preview frame with zero detached floating gap` | Verified Failing |
| `BUG-HUB-LAY-002a` | Oversized Sparse Grid Tracks | `apps/desktop/src/styles/browser-hub.css`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | `BUG-HUB-LAY-002a: sparse 1- and 2-space grids must cap desktop card track width <= 340px even with multi-host selector on 1440px+ viewports` | Verified Failing |
| `BUG-HUB-LAY-002b` | Add-Card Geometry Parity | `apps/desktop/src/components/BrowserSpacesHub.tsx`, `apps/desktop/src/styles/browser-hub.css` | `BUG-HUB-LAY-002b: '+ 新建浏览器空间' card must match space card outer ring framing, preview dimensions, and top-edge alignment` | Verified Failing |
| `BUG-HUB-LAY-003` | Resting Cobalt-Blue Token Bleed | `apps/desktop/src/styles/browser-hub.css`, `apps/desktop/src/styles/tokens.css` | `BUG-HUB-LAY-003: hub CSS/TSX must contain zero hardcoded blue and resting '+ 新建浏览器空间' / quick actions / dialog chrome must not resolve to cobalt blue` | Verified Failing |
| `BUG-HUB-LAY-004a` | Blank-Page White Thumbnail | `apps/desktop/src/components/BrowserSpacesHub.tsx`, `apps/desktop/src/views/WorkbenchView.tsx` | `BUG-HUB-LAY-004a: blank/new-tab spaces (about:blank or empty URL) must render structured .bhub-preview-fallback chrome instead of a blank white screenshot <img>` | Verified Failing |
| `BUG-HUB-LAY-004b` | Metadata Row Span & Truncation | `apps/desktop/src/styles/browser-hub.css`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | `BUG-HUB-LAY-004b: space card metadata row must span 100% card width with min-width:0 and truncate overflow protection` | Verified Failing |
| `BUG-HUB-LAY-005` | Header Bar Alignment & Primitives | `apps/desktop/src/styles/browser-hub.css`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | `BUG-HUB-LAY-005: top header bar must align controls at uniform height, protect center overflow, omit dead chevron when filter cannot cycle, and use Pocket primitives only` | Verified Failing |
| `BUG-HUB-LAY-006` | Multi-Count Responsive Stress Matrix | `apps/desktop/src/components/BrowserSpacesHub.tsx`, `apps/desktop/src/styles/browser-hub.css` | `BUG-HUB-LAY-006: layout stress matrix across 0, 1, 2, 3, 5, 8, 12 spaces and 360px..1920px viewports enforces balanced DOM, ring parity, zero orphaned wrappers, and bounded tracks` | Verified Failing |

---

## Root-Cause Diagnosis

### 1. Thumbnail Shrink-Wrap to ~59% Width & Floating `[分屏] [删除]` Actions (`BUG-HUB-LAY-001a`, `BUG-HUB-LAY-001b`)

- In `apps/desktop/src/styles/browser-hub.css`, `.bhub-card-main` (lines 561–575) is a `<button>` with `display: flex; flex-direction: column; width: 100%;` that omits `align-items: stretch;`.
- Both WebKit (`WKWebView`) and Blink (`WebView2` / Chromium) User-Agent stylesheets apply `button { align-items: flex-start; }`, overriding the Flexbox default `stretch`.
- Because `.ego-hub-card-ring` (lines 523–528) and `.bhub-card-foot` (lines 788–795) both omit `width: 100%`, they shrink-wrap to intrinsic content width:
  - When a native space holds a `320pt` `WKSnapshotConfiguration` JPEG (`apps/desktop/src-tauri/src/browser.rs:841`), `.ego-hub-card-ring` collapses to `330px` (`~59%` of a `542px` grid track, height `200px`).
  - `.bhub-card-foot` collapses to text width so the title and `原生` badge bunch together on the left instead of spanning the card width.
- Meanwhile, `<div class="bhub-card-actions">` uses `position: absolute; top: 8px; right: 8px;` relative to the full-width `<article class="bhub-card">`, floating `~209px` outside the collapsed thumbnail in blank white space.
- Even after fixing stretch, `top: 8px; right: 8px;` crosses `.ego-hub-card-ring`'s `5px` outer inset (`padding: 3px` + `border: 2px`), leaving only `3px` inner margin inside `.bhub-preview`; actions must clear the ring inset by at least `6px` (e.g., `top: 13px; right: 13px;`).
- `.bhub-new-card` (lines 896–908) is also a flex-column `<button>` missing `width: 100%; align-items: stretch;`.

### 2. Oversized 542px Half-Screen Slabs & Add-Card Geometry Mismatch (`BUG-HUB-LAY-002a`, `BUG-HUB-LAY-002b`)

- In `apps/desktop/src/components/BrowserSpacesHub.tsx` (lines 959–968), `modalWidth` jumps to `1140px` whenever `showHostSelect` is `true` (any setup with `>= 2` online hosts), even when `totalCards === 2` (`1 space + 1 "+" card`).
- In `apps/desktop/src/styles/browser-hub.css` (lines 500–506), `.bhub-grid.is-two` (`repeat(2, minmax(0, 1fr))`) and `.bhub-grid.is-three` (`repeat(3, minmax(0, 1fr))`) impose no column max-width cap (unlike `.bhub-grid.is-single` which caps at `minmax(0, 320px)`). Inside a `1140px` dialog, two cards balloon to `542px x 339px` slabs (`4x` the pixel area of the 4-column card scale).
- `SpacePreviewCard` wraps `.bhub-preview` inside `<div class="ego-hub-card-ring">` (`5px` inset per side), whereas `.bhub-new-card` renders `<div class="bhub-new-preview">` directly without `.ego-hub-card-ring`. This creates a `5px` vertical top-edge offset and `10px` width / `6.25px` height mismatch between adjacent cards.

### 3. Cobalt-Blue Resting Chrome Under Default `minimal-white` Theme (`BUG-HUB-LAY-003`)

- `browser-hub.css` contains zero hardcoded blue hex/rgb literals, **but** styles resting (non-hover) chrome on `.bhub-new-preview` (line 914), `.bhub-new-plus` (lines 944–946), `.bhub-quick-btn` (line 739), and `.pk-dialog.bhub-dialog` (line 46) using `--line-pink`, `--accent-soft`, and `--accent-text`.
- In `apps/desktop/src/styles/tokens.css` (default `minimal-white` theme), `--line-pink` resolves to `rgba(37, 99, 235, 0.24)` / `rgba(96, 165, 250, 0.28)`, `--accent-soft` resolves to `#EFF6FF`, and `--accent-text` resolves to `#1D4ED8` / `#93C5FD`.
- Switching resting chrome on `.bhub-new-preview`, `.bhub-new-plus`, `.bhub-quick-btn`, and `.pk-dialog.bhub-dialog` to neutral resting tokens (`--divider`, `--surface-2`, `--muted` / `--ink`) while activating `var(--primary)` / `var(--on-primary)` on `:hover` / `:focus-visible` eliminates blue bleed on `minimal-white` and adapts automatically to `blush-pink` (`--primary: #FF8FB3`) and all dark/community themes without breaking `themes.test.ts`.

### 4. Blank-Page White Screenshot Suppressing Structured Placeholder (`BUG-HUB-LAY-004a`, `BUG-HUB-LAY-004b`)

- In `apps/desktop/src/views/WorkbenchView.tsx` (lines 1787–1793), the native `"loaded"` event triggers `captureNativeSpacePreview(tab.id)` without skipping `about:blank` or `file://` URLs, capturing a solid white `320pt` JPEG into `browserSpacesStore`.
- In `apps/desktop/src/components/BrowserSpacesHub.tsx` (lines 348–350), `SpacePreviewCard` renders `<img class="bhub-preview-img" src={imgSrc} />` whenever `space.previewDataUrl` is present, even when `activePage?.url` is `"about:blank"` or empty — hiding the structured `.bhub-preview-fallback` chrome (window dots, `起始页` domain pill, title, and subtitle) behind a blank white box.
- Real navigated spaces (non-blank URLs with `previewDataUrl`) must continue rendering `<img class="bhub-preview-img">` (preserving compatibility with `apps/desktop/test/browserSpacesHub.test.ts`).

### 5. Top Header Bar Alignment & Dead Filter Chevron (`BUG-HUB-LAY-005`)

- `.ego-hub-center` omits `min-width: 0`.
- Toolbar heights inside `.ego-hub-head` are inconsistent: `.bhub-host-select-trigger`, `.bhub-toolbar-icon`, and `.bhub-search-input` are `28px`, while `.bhub-filter-seg` computes to `34px` (`26px` buttons + `6px` vertical padding + `2px` border), a `6px` height mismatch.
- When `handoffCount === 0 && workingCount === 0 && filter === "all"`, `.ego-hub-title-btn` still renders an enabled clickable button with `<ChevronDown />` even though `cycleFilter()` is a no-op.

### 6. Existing Protected Test Compatibility Notes

Fixes satisfying this suite must preserve all existing contracts in `apps/desktop/test/browserSpacesHub.test.ts`, `apps/desktop/test/browserHubLayering.test.ts`, `apps/desktop/test/themes.test.ts`, and `apps/desktop/test/uiGuardrails.test.ts`:

- Keep `<article class="bhub-card ..."><button type="button" class="bhub-card-main">...</button><div class="bhub-card-actions">...</div></article>` sibling structure (zero nested buttons).
- Keep `<h2 class="bhub-title">N 个浏览器空间</h2>`, `class="ego-hub-head"`, `class="bhub-grid ego-grid-4"`, and `max-width:640px` or `max-width:1140px` on the compact single-space dialog.
- Keep `z-index` layering `150 / 160 / 170 / 180` and transform-only `bhubDialogIn` animation.
- Keep `DEFAULT_THEME_ID === "minimal-white"` intact.
