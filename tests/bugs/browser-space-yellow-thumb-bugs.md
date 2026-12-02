# BrowserSpacesHub Mustard-Yellow Thumbnail Bug Ledger (`BUG-YTHUMB-001`..`004`)

Executable failing-first TDD regressions reproducing the solid mustard-yellow (`#8e6403`) thumbnail defect observed in `BrowserSpacesHub` native browser space cards on macOS.

Paired executable suite: [`tests/bugs/browser-space-yellow-thumb-bugs.test.ts`](./browser-space-yellow-thumb-bugs.test.ts).

Every test case in this ledger is verified failing strictly on `AssertionError [ERR_ASSERTION]` on unmodified commit `4f70e15`.

## Reproduction Command

Run standalone from repository root (zero extra flags required):

```sh
node --test tests/bugs/browser-space-yellow-thumb-bugs.test.ts
```

## Summary

| Bug ID | Area | Target Files | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-YTHUMB-001a` | Rust Bounds Helpers & Unit Tests | `apps/desktop/src-tauri/src/browser.rs` | `BUG-YTHUMB-001a: browser.rs defines should_apply_bounds (>= 64x64) and normalize_open_rect (fallback window/1024x680) with inline Rust unit tests` | Verified Failing |
| `BUG-YTHUMB-001b` | Rust `open()` & `browser_set_bounds` Guard | `apps/desktop/src-tauri/src/browser.rs` | `BUG-YTHUMB-001b: browser_set_bounds no-ops on collapsed < 64x64 rects and open() guards existing-panel reuse without shrinking or flashing w.show()` | Verified Failing |
| `BUG-YTHUMB-002a` | Rust Snapshot View-Size & Pixel Validator | `apps/desktop/src-tauri/src/browser.rs` | `BUG-YTHUMB-002a: browser.rs defines is_valid_snapshot_view_size and validate_snapshot_rgba with inline Rust unit tests for #8e6403 rejection and real-page acceptance` | Verified Failing |
| `BUG-YTHUMB-002b` | Rust `browser_snapshot` & Sibling Screenshot Guard | `apps/desktop/src-tauri/src/browser.rs` | `BUG-YTHUMB-002b: browser_snapshot enforces http(s) URL check, view-size guard, RGBA validation, and opaque RGB white flattening; sibling browser_capture_screenshot guards collapsed viewports` | Verified Failing |
| `BUG-YTHUMB-003a` | `WebPane` `useLayoutEffect` Active/Bounds Guard | `apps/desktop/src/views/WorkbenchView.tsx` | `BUG-YTHUMB-003a: WebPane useLayoutEffect includes active in deps and skips native.browserOpen / native.browserSetBounds whenever !active or bounds < 64x64` | Verified Failing |
| `BUG-YTHUMB-003b` | `WebPane` Loaded Auto-Snapshot Guard | `apps/desktop/src/views/WorkbenchView.tsx` | `BUG-YTHUMB-003b: WebPane "loaded" auto-snapshot skips captureNativeSpacePreview when !active or collapsed while preserving about:blank guard` | Verified Failing |
| `BUG-YTHUMB-004a` | Frontend Degenerate Frame Rejection & SSR Safety | `apps/desktop/src/lib/browserPreviewGuard.ts` | `BUG-YTHUMB-004a: browserPreviewGuard rejects solid mustard-yellow (#8e6403 +/- JPEG variation at 640x640 and 32x20), pure white/black, 1x1, and 640x10 strip, and returns null in Node SSR` | Verified Failing |
| `BUG-YTHUMB-004b` | Frontend Real-Page Acceptance | `apps/desktop/src/lib/browserPreviewGuard.ts` | `BUG-YTHUMB-004b: browserPreviewGuard accepts minimal real webpages (97.5% white + 2.5% dark text/header bar) and rich multi-color webpages` | Verified Failing |
| `BUG-YTHUMB-004c` | Legacy Persisted Thumbnail Stripping | `apps/desktop/src/lib/browserSpaces.ts` | `BUG-YTHUMB-004c: browserSpaces.ts loadInitial() strips any legacy persisted previewDataUrl from localStorage across reload` | Verified Failing |
| `BUG-YTHUMB-004d` | Capture & Card `onLoad` Defense-in-Depth | `apps/desktop/src/lib/browserSpaces.ts`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | `BUG-YTHUMB-004d: captureNativeSpacePreview uses validatePreviewDataUrlInBrowser and SpacePreviewCard validates loaded <img> pixels in onLoad via analyzePreviewPixels -> .bhub-preview-fallback` | Verified Failing |

---

## Root-Cause Diagnosis

Live macOS reproduction confirmed that the solid mustard-yellow card thumbnail (`mean RGB ~[142, 99, 4]`, `#8e6403`, `std ~1.0`, `dominant_ratio = 1.0`, `640x640` square) is **not** an alpha-channel artifact on a transparent WebView, but a 6-step collapse-and-upscale failure chain:

1. **Inactive `WebPane` mounts inside `display:none` (`0x0` bounding rect)**:
   - Inactive web tabs render with `display: none` (`apps/desktop/src/shell/ShellWork.tsx` and `apps/desktop/src/views/WorkbenchView.tsx`), so `hostRef.current.getBoundingClientRect()` returns `{ width: 0, height: 0 }`.
2. **`WebPane` opens and resizes native panels while inactive/collapsed (`BUG-YTHUMB-003`)**:
   - `WebPane`'s `useLayoutEffect` omits `active` from its dependency array and unconditionally invokes `native.browserOpen(...)` on mount and `native.browserSetBounds(...)` inside `sync()` / `ResizeObserver`, even when `!active` or `bounds` is `< 64x64`.
   - Switching away from an already-loaded active web tab hides `.web-pane` (`display: none`), firing `ResizeObserver` with `{0, 0, 0, 0}` and shrinking the live `WKWebView` down to `1x1` pt.
   - The `"loaded"` event listener also schedules `captureNativeSpacePreview(tab.id)` after 450ms without checking whether the tab is active and non-collapsed.
3. **Rust `clamp()` turns `0x0` into `1x1` pt (`BUG-YTHUMB-001`)**:
   - `apps/desktop/src-tauri/src/browser.rs` `clamp()` floors width and height to `1.0`.
   - `browser_set_bounds` blindly applies `1x1` to live panels, and `open()`'s existing-panel branch shrinks and calls `w.show()` even when incoming bounds are `0x0`.
4. **`browser_snapshot` upscales `1x1` pt 320x into a solid `640x640` JPEG (`BUG-YTHUMB-002`)**:
   - `browser_snapshot` sets `snapshotWidth = 320.0` (`640px` @ 2x Retina) without checking `wk.bounds().size` or `w.url()`.
   - When the `WKWebView` is `1x1` pt on a page whose top-left `(0, 0)` banner pixel is autumn mustard-yellow (`#8e6403`), WebKit samples that single pixel and stretches it to a `640x640` solid mustard-yellow square with JPEG block noise (`std ~1.0`).
   - `browser_snapshot` also encodes the 4-channel TIFF `NSBitmapImageRep` straight to JPEG without flattening alpha onto opaque white RGB and without rejecting flat/monochrome frames.
   - Sibling command `browser_capture_screenshot` lacks the same minimum viewport guard (`is_valid_snapshot_view_size`).
5. **Frontend defense-in-depth gaps (`BUG-YTHUMB-004`)**:
   - `browserSpaces.ts` `loadInitial()` spreads persisted space objects (`{ ...s }`) without stripping any legacy `previewDataUrl` field from `localStorage`.
   - Neither `captureNativeSpacePreview()` nor `SpacePreviewCard` (`<img onLoad>`) validates thumbnail dimensions or pixel variance before displaying the image.

---

## Pinned Fix Contracts

1. **Rust (`apps/desktop/src-tauri/src/browser.rs`)**:
   - `pub(crate) fn should_apply_bounds(width: f64, height: f64) -> bool`: finite and `width >= 64.0 && height >= 64.0`.
   - `pub(crate) fn normalize_open_rect(...)`: never returns `< 64.0 x 64.0`; falls back to window size or `1024.0 x 680.0` when incoming rect is collapsed.
   - `browser_set_bounds`: no-op (`Ok(())`) when `!should_apply_bounds(rect.width, rect.height)`.
   - `open()`: existing-panel reuse branch no-ops (`Ok(())`) without shrinking or flashing `w.show()` on collapsed bounds; new-panel path uses `normalize_open_rect(...)`.
   - `pub(crate) fn is_valid_snapshot_view_size(width: f64, height: f64) -> bool`: finite, `width >= 120.0 && height >= 80.0`, and aspect ratio in `[0.25, 5.0]`.
   - `pub(crate) fn validate_snapshot_rgba(pixels: &[u8], width: usize, height: usize, bytes_per_row: usize, samples_per_pixel: usize) -> Result<SnapshotQualityStats, &'static str>`: computes `max_channel_std` and `dominant_ratio`, rejecting frames with `max_channel_std < 4.5 && dominant_ratio >= 0.97` while accepting minimal real pages (~2% text) and rich pages.
   - `browser_snapshot`: checks `http(s)` URL, guards `wk.bounds().size` via `is_valid_snapshot_view_size`, validates pixels via `validate_snapshot_rgba`, and flattens RGBA onto opaque white RGB before JPEG encoding.
   - `browser_capture_screenshot`: guards `wk.bounds().size` via `is_valid_snapshot_view_size`.
2. **Frontend (`apps/desktop/src/lib/browserPreviewGuard.ts`, `browserSpaces.ts`, `WorkbenchView.tsx`, `BrowserSpacesHub.tsx`)**:
   - `PreviewQualityResult`, `analyzePreviewPixels(rgba, width, height)`, `isValidPreviewDimensions(width, height)` (`width >= 64 && height >= 40`, aspect in `[0.25, 5.0]`), `validatePreviewDataUrlInBrowser(dataUrl)` (returns `null` in Node SSR when DOM canvas is absent).
   - `WorkbenchView.tsx`: `WebPane` `useLayoutEffect` includes `active` in deps and skips `browserOpen` / `browserSetBounds` when `!active` or bounds `< 64x64`; `"loaded"` snapshot skips inactive/collapsed panes while preserving the `about:blank` guard (`BUG-HUB-LAY-004a`).
   - `browserSpaces.ts`: `loadInitial()` strips any legacy `previewDataUrl`; `captureNativeSpacePreview()` drops degenerate captures via `validatePreviewDataUrlInBrowser`; `updateBrowserSpacePreview()` stays synchronous for protected-test compatibility (`apps/desktop/test/browserSpaces.test.ts`).
   - `BrowserSpacesHub.tsx`: `SpacePreviewCard` inspects loaded `<img>` pixels in `onLoad` via an offscreen 2D canvas + `analyzePreviewPixels`, flipping `imgFailed` to `true` (`.bhub-preview-fallback`) on degenerate frames while keeping Node SSR rendering compatible with `apps/desktop/test/browserSpacesHub.test.ts`.
