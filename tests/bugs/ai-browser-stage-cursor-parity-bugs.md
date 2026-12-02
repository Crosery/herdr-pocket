# AI Browser Stage Geometry, Cursor Policy, CDP/CEF Parity & Diagnostic Telemetry Bug Ledger

Executable failing-first TDD specification for eliminating four interlocking defect families in Herdr Pocket's AI Browser (`AI 引擎` CDP `PortalRemoteStage` + standalone `CEF 158` + `AiBrowserTabPane` + `hostd` `CdpSession`/`AiBrowserEngine`):

- **Bug A (`BUG-AIB-STAGE-001`, `BUG-AIB-STAGE-002`)**: 1/4 shrunken viewport (`~35% x 35%` content + giant gray void) caused by unserialized `captureThumbnail(clip.scale < 1)` permanently corrupting Chromium's `Emulation` device metrics, cascading `onScreencastFrame` `viewportW/H` overwrites, local host resolution clamps (`1600x1100` / `maxWidth: 1440`), and local AI spaces stranding on headless CDP instead of starting/attaching installed standalone CEF.
- **Bug B (`BUG-AIB-CURSOR-001`)**: Stuck fake white/black cursor arrow painted on mouseleave (`|| !hovering`), un-cleared `setCursorOverlay(null)` / `sp.cursor` on Agent `finish` / `takeover` / human click auto-takeover, double cursors (`.portal-remote-cursor` overlapping `.aib-ghost-pointer`), and hardcoded `"default"` human hover cursor.
- **Bug C (`BUG-AIB-PARITY-001`)**: Broken CDP coordinate mapping for element grab & annotation pins, missing live scroll/hover tracking, dead grab screenshot fallback, missing CEF `cefTabEval` / `cefTabSetZoom`, missing CEF frozen backdrop (`cefTabFramePng`) on blocking overlays/armed-pick, Find bar blanking CEF instead of docking outside stage, uncentered CEF viewport presets, CDP zoom-out clamp (`Math.max(1, zoom)`), CDP viewport preset `"default"` reset no-op, color-scheme dropping on reload, Find highlights lingering on close, and missing `active` prop from `ShellWork.tsx`.
- **Diag Telemetry (`BUG-AIB-DIAG-001`)**: Runtime browser diagnostic telemetry (`browserDiagTelemetry.ts`) detecting geometry shrink, double/stuck cursors, degenerate thumbnails, and tool failures, paired with a secret-redacted Chinese scenario reproduction timeline (`formatScenarioReproReport`) and 1-click `"复制场景复现报告"` action in browser `⋯` menus.

All 16 tests in [`tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts`](./ai-browser-stage-cursor-parity-bugs.test.ts) and all 6 runtime tests in [`apps/hostd/test/cdp-capture-serialization.test.ts`](../../apps/hostd/test/cdp-capture-serialization.test.ts) currently fail strictly on `AssertionError [ERR_ASSERTION]` on unmodified commit `4f70e15` (zero loader or syntax errors).

## Reproduction Commands

Run directly from repository root (zero external loader flags required):

```sh
node --test tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts
node --test apps/hostd/test/cdp-capture-serialization.test.ts
```

Or through package/PR verification gates:

```sh
pnpm --filter @herdr-pocket/hostd test
pnpm verify:pr
```

## Summary

| Bug ID | Severity | Target Files | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `BUG-AIB-STAGE-001` | Critical | `apps/hostd/src/portal/cdpBrowser.ts`; `apps/desktop/src/components/AiBrowserTabPane.tsx` | `BUG-AIB-STAGE-001a`, `BUG-AIB-STAGE-001b`, plus hostd runtime `001a`/`001b`/`001c` | Verified Failing |
| `BUG-AIB-STAGE-002` | High | `apps/desktop/src/components/BrowserSpacesHub.tsx`; `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/hostd/src/portal/cdpBrowser.ts` | `BUG-AIB-STAGE-002` | Verified Failing |
| `BUG-AIB-CURSOR-001` | Critical | `apps/desktop/src/lib/portalStageCoords.ts` (new); `apps/desktop/src/components/PortalRemoteStage.tsx`; `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/hostd/src/aiBrowserEngine.ts` | `BUG-AIB-CURSOR-001a`, `BUG-AIB-CURSOR-001b`, `BUG-AIB-CURSOR-001c`, plus hostd runtime `takeover`/`finish`/`auto-takeover` | Verified Failing |
| `BUG-AIB-PARITY-001` | Critical | `apps/desktop/src/lib/portalStageCoords.ts` (new); `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/desktop/src/components/PortalRemoteStage.tsx`; `apps/desktop/src/components/BrowserAnnotationOverlay.tsx`; `apps/desktop/src/shell/ShellWork.tsx`; `plugins/pocket/ai-browser/cef/engine/src/{ipc.rs,engine.rs}`; `apps/desktop/src-tauri/src/{cef_host.rs,lib.rs}`; `apps/desktop/src/lib/{bridge.ts,native.ts,browserEngineAdapter.ts}` | `BUG-AIB-PARITY-001a` .. `BUG-AIB-PARITY-001g` | Verified Failing |
| `BUG-AIB-DIAG-001` | High | `apps/desktop/src/lib/browserDiagTelemetry.ts` (new); `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/desktop/src/components/PortalRemoteStage.tsx`; `apps/desktop/src/views/WorkbenchView.tsx`; `apps/desktop/src/components/BrowserParityToolbar.tsx` | `BUG-AIB-DIAG-001a`, `BUG-AIB-DIAG-001b`, `BUG-AIB-DIAG-001c` | Verified Failing |

---

## Pinned Shared Contracts

### 1. Pure Stage Coordinate & Cursor Policy Module (`apps/desktop/src/lib/portalStageCoords.ts`, NEW)

100% pure TypeScript module importable directly in Node tests and desktop React components:

- `export interface StageFrameMetrics { stageWidth: number; stageHeight: number; contentWidth: number; contentHeight: number; zoom?: number; panX?: number; panY?: number }`
- `export interface ContainedFrameRect { left: number; top: number; width: number; height: number; scaleX: number; scaleY: number }`
- `export function computePortalFrameRect(m: StageFrameMetrics): ContainedFrameRect`
  - Computes object-fit-contained rectangle scaled by `zoom` (supporting zoom-out `< 1`, e.g. `0.5x`, without clamping to `>= 1`) and shifted by `(panX, panY)`.
- `export function stagePointToGuestPoint(stageX: number, stageY: number, m: StageFrameMetrics): { x: number; y: number; inside: boolean }`
  - Exact inverse of `guestPointToStagePoint` (`< 0.5px` round-trip error); sets `inside: false` for clicks in letterbox/pillarbox bars.
- `export function guestPointToStagePoint(guestX: number, guestY: number, m: StageFrameMetrics): { x: number; y: number }`
- `export function guestRectToStageRect(rect: { x: number; y: number; width: number; height: number }, m: StageFrameMetrics): { x: number; y: number; width: number; height: number }`
- `export function shouldShowPortalOverlayCursor(input: { hasLiveFrame: boolean; controlMode: "view" | "pointer" | "trackpad"; showRemoteCursor: boolean; hovering: boolean; agentCursorActive: boolean; hasExternalGhostPointer: boolean }): boolean`
  - Returns `false` whenever `hasLiveFrame === false` or `controlMode === "view"`.
  - Returns `false` whenever `hasExternalGhostPointer === true` in `"pointer"` mode (prevents double cursor alongside `.aib-ghost-pointer`).
  - Returns `false` when `controlMode === "pointer" && showRemoteCursor && !agentCursorActive`, **even when `hovering === false`** (eliminates stuck fake cursor on mouseleave).
  - Returns `true` when `controlMode === "pointer" && showRemoteCursor && agentCursorActive && !hovering && !hasExternalGhostPointer`.
  - Returns `true` when `controlMode === "pointer" && !showRemoteCursor && hovering && !hasExternalGhostPointer`.
  - Returns `true` when `controlMode === "trackpad" && hasLiveFrame && !hasExternalGhostPointer`.

### 2. Browser Diagnostic Telemetry & Scenario Repro Timeline (`apps/desktop/src/lib/browserDiagTelemetry.ts`, NEW)

- `export type BrowserDiagKind = "stage.geometry" | "cursor.state" | "tool.action" | "thumb.quality"`
- `export function trackBrowserStageGeometry(data: { engine: string; stageWidth: number; stageHeight: number; frameWidth: number; frameHeight: number; viewportWidth: number; viewportHeight: number; dpr: number; zoom: number }): { anomalous: boolean; fillRatio: number; reason?: string }`
  - Flags `anomalous: true` and records a `"warn"` event when `fillRatio < 0.75` or frame/viewport dimensions mismatch significantly (e.g. `560x385` inside `1600x1100`).
- `export function trackBrowserCursorState(data: { engine: string; owner: "agent" | "user" | "none"; overlayCount: number; hovering: boolean; cursorKind?: string; x?: number; y?: number }): { anomalous: boolean; reason?: string }`
  - Flags `anomalous: true` and records a `"warn"` event when `overlayCount > 1` (double cursor) or `owner === "none" && overlayCount > 0` (stuck idle cursor).
- `export function trackBrowserToolAction(data: { engine: string; tool: "grab" | "annotate" | "markup" | "find" | "zoom" | "viewport" | "color-scheme" | "devtools" | "cookie"; phase: "start" | "ok" | "error"; detail?: string; durationMs?: number }): void`
- `export function trackBrowserThumbQuality(data: { spaceId: string; width: number; height: number; maxChannelStd: number; dominantRatio: number; accepted: boolean; reason?: string }): void`
- `export function getRecentBrowserDiagEvents(limit?: number): Array<{ ts: number; kind: BrowserDiagKind; level: "info" | "warn" | "error"; summary: string; data: Record<string, unknown> }>`
- `export function clearBrowserDiagEvents(): void`
- `export function formatScenarioReproReport(snapshot: { engine: string; url?: string; stageRect?: { width: number; height: number }; viewport?: { width: number; height: number }; cursorOwner?: string; annotationCount?: number; activeTool?: string }): string`
  - Returns a structured Chinese scenario reproduction report containing active snapshot state, detected anomalies, and recent diagnostic timeline, with strict redaction of `Bearer` tokens, `Cookie` headers, and sensitive query parameters (`token`, `session`, etc.).

### 3. CEF Engine, Tauri & Desktop Bridge Additions

- CEF engine (`plugins/pocket/ai-browser/cef/engine/src/{ipc.rs,engine.rs}`):
  - `POST /v1/tabs/{id}/eval` -> executes JavaScript via CEF DevTools `Runtime.evaluate`.
  - `POST /v1/tabs/{id}/zoom` -> updates browser zoom via CEF host `set_zoom_level`.
- Tauri host (`apps/desktop/src-tauri/src/{cef_host.rs,lib.rs}`):
  - `cef_tab_eval`, `cef_tab_set_zoom` implemented in `cef_host.rs` and registered in `lib.rs`.
- Desktop bridge (`apps/desktop/src/lib/{bridge.ts,native.ts}`):
  - `cefTabEval(id, js)` and `cefTabSetZoom(id, factor)`.

---

## Detailed Defect Ledger

### BUG-AIB-STAGE-001 (Critical): Unserialized `captureThumbnail(clip.scale < 1)` permanently shrinks Chromium viewport to ~35% x 35%
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:824-827,1132-1210,1485-1532`; `apps/desktop/src/components/AiBrowserTabPane.tsx:792-825`
- **Expected**:
  - `CdpSession` serializes all `Page.captureScreenshot` calls (`captureThumbnail`, `captureOnce`, `capturePng`) through a single per-session queue (`maxConcurrency === 1`).
  - `captureThumbnail` never passes `clip.scale < 1` to `Page.captureScreenshot`.
  - `onScreencastFrame` preserves explicit `viewportW/viewportH` set via `setViewport` instead of overwriting them with corrupted metadata (`560x385`).
  - `AiBrowserTabPane.tsx` removes the `1600x1100` local viewport clamp and `maxWidth: 1440` local screencast cap.
- **Actual**: Concurrent `captureThumbnail(560, 54)` overlaps `captureOnce()` and `capturePng()` (max concurrency = 3) with `clip.scale = 0.35`, permanently corrupting Chromium `Emulation` metrics; `onScreencastFrame` overwrites `viewportW` to `560`; local host caps viewport at `1600x1100` and screencast at `maxWidth: 1440`.

### BUG-AIB-STAGE-002 (High): Local AI spaces strand on headless CDP instead of starting/attaching installed standalone CEF
- **Location**: `apps/desktop/src/components/BrowserSpacesHub.tsx:885-897`; `apps/desktop/src/components/AiBrowserTabPane.tsx:768-785,1394`; `apps/hostd/src/portal/cdpBrowser.ts:2176`
- **Expected**: `BrowserSpacesHub` probes and starts installed local CEF before calling `browser.act { op: "open" }`, and `AiBrowserTabPane` does not block CEF adoption on `(!isAiAssociated && !portalItem)`.
- **Actual**: `BrowserSpacesHub` opens spaces via `hostd` headless Chrome before CEF starts; `AiBrowserTabPane` never attaches CEF afterward.

### BUG-AIB-CURSOR-001 (Critical): Stuck idle fake cursor, double cursor during Agent ops, hardcoded hover cursor, and un-cleared hostd cursor overlays
- **Location**: `apps/desktop/src/components/PortalRemoteStage.tsx:452-466,784-800`; `apps/desktop/src/components/AiBrowserTabPane.tsx:2766-2833`; `apps/hostd/src/aiBrowserEngine.ts:1139-1145,1730-1741,1788-1795`
- **Expected**: `PortalRemoteStage` uses `shouldShowPortalOverlayCursor` (zero `|| !hovering`), suppresses its overlay cursor when `AiBrowserTabPane` renders `.aib-ghost-pointer`, resolves dynamic remote CSS cursor styles, and `AiBrowserEngine` calls `setCursorOverlay(null)` + clears `sp.cursor` on `finish`, `takeover`, and human click auto-takeover.
- **Actual**: `|| !hovering` paints a frozen white/black arrow on every mouseleave; `stageCursorStyle` hardcodes `"default"`; `.portal-remote-cursor` and `.aib-ghost-pointer` paint simultaneously; all three hostd exit paths leave `cursorOverlay` non-null (and auto-takeover leaves `sp.cursor` set).

### BUG-AIB-PARITY-001 (Critical): Broken CDP/CEF annotation coordinates, missing CEF eval/zoom/backdrop/docked-find, and CDP toolbar regressions
- **Location**: `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/desktop/src/components/PortalRemoteStage.tsx`; `apps/desktop/src/shell/ShellWork.tsx`; `plugins/pocket/ai-browser/cef/engine/src/{ipc.rs,engine.rs}`; `apps/desktop/src-tauri/src/{cef_host.rs,lib.rs}`; `apps/desktop/src/lib/{bridge.ts,native.ts}`
- **Expected**: Full bidirectional `portalStageCoords.ts` transform (`<0.5px` accuracy), CDP grab/pin inverse mapping + live scroll + `hoveredPayload` + real grab PNG capture, full CEF `cefTabEval` & `cefTabSetZoom` stack, CEF frozen backdrop via `cefTabFramePng`, docked Find bar outside CEF stage, centered CEF viewport presets, CDP zoom-out `< 100%`, CDP viewport preset `"default"` reset, per-site color scheme reload persistence, Find clear-on-close, and `ShellWork.tsx` `active` prop wiring.
- **Actual**: Raw stage coordinates sent directly to `elementFromPoint`, `scrollX/Y` stuck at `0`, no `hoveredPayload`, hardcoded fallback toast in `handleCopyGrabScreenshot`, missing CEF eval/zoom routes & commands, no CEF frozen backdrop, `!findState.open` blanks CEF, uncentered CEF preset bounds, `Math.max(1, zoom)` blocks zoom-out, `!activeViewportPreset` returns early, color scheme drops on reload, Find close leaves selection, and `ShellWork` omits `active`.

### BUG-AIB-DIAG-001 (High): Missing browser diagnostic telemetry & 1-click Chinese scenario repro report
- **Location**: `apps/desktop/src/lib/browserDiagTelemetry.ts` (missing); `apps/desktop/src/components/{AiBrowserTabPane.tsx,PortalRemoteStage.tsx,BrowserParityToolbar.tsx}`; `apps/desktop/src/views/WorkbenchView.tsx`
- **Expected**: `browserDiagTelemetry.ts` tracks stage geometry, cursor state, thumbnail quality, and tool actions, detects anomalies, formats a secret-redacted Chinese scenario reproduction timeline, and wires `"复制场景复现报告"` into browser `⋯` menus.
- **Actual**: Module and telemetry integrations do not exist yet.

---

## Existing Protected Test Compatibility Notes

Fixes satisfying this suite must preserve all existing contracts in `tests/bugs/browser-native-workbench-parity-bugs.test.ts` (`BUG-NAT-007a/b/c`), `tests/bugs/browser-auto-cookie-sync-bugs.test.ts`, and `apps/desktop/test/portalAndToolUpdates.test.ts`:

- Keep `const cefSurfaceVisible = Boolean(...);` in `AiBrowserTabPane.tsx` free of literal `grabState.status === "idle"` and `pageAnnotations.length === 0` clauses (`BUG-NAT-007a`); gate armed-pick backdrop occlusion through `annotationBlockingOverlay` or a dedicated backdrop boolean instead.
- Keep zero emojis in `PortalRemoteStage.tsx` and desktop UI/test files (`portalAndToolUpdates.test.ts`).
- Keep `autoCookieSync` local-host gating and ephemeral CEF `spaceId` isolation intact (`BUG-AUTOCOOKIE-07b`, `08c`).
