# 20,000-Scenario Extreme Adversarial Browser Fuzz & Live Resilience E2E Specification

Executable suites:
- Layer 5 Extreme Fuzz: `tests/simulation/browser-extreme-fuzz-20k.test.ts`
- Layer 4 Multi-Component E2E: `tests/e2e/browser-live-resilience.test.ts`

## Overview

This specification pairs a **20,000-scenario deterministic extreme/adversarial fuzz suite** (4 harnesses × 5,000 scenarios, target runtime `< 5s`) with a **multi-component browser live resilience E2E suite** wiring real `CdpSession` (over loopback WebSocket mock CDP transport), `AiBrowserEngine`, `PortalManager`, `aiBrowserPip`, and `browserTabBadges`.

- **Deterministic PRNG**: Mulberry32 seeded from `SIM_SEED` (default `20261202`), with per-harness and per-iteration seed mixing and zero `Math.random()` calls.
- **Reproducible Diagnostics**: Every fuzz assertion formats `seed=<n> harness=<name> iter=<i> step=<step>: <detail> | input=... | expected=... | actual=...`.
- **Self-Contained Runner Compatibility**: Both suites register self-contained `node:module` `registerHooks` (resolving workspace packages and git-worktree `node_modules` automatically) so plain `node --test` runs directly from the repository root with zero extra flags.
- **Zero-Conflict Protected-Test Alignment**:
  - Preserves `tests/bugs/browser-markup-bugs.test.ts` (`handleTextInputKeyDown({ key: "Escape", isComposing: true }) === "cancel"`) by enforcing IME `Escape` suppression on `handleMarkupGlobalKeyDown(..., { isComposing: true })` (returning `"ignore"`) and UI keydown handlers.
  - Preserves `apps/hostd/test/aiBrowserEngine.test.ts` (viewport input during `agentWorking` does not immediately mutate active AI layout) by verifying that viewer `1953x1314` viewport resize sent during `agentWorking` is queued and flushed onto the active CDP session upon `handoff` / `takeover` without requiring a second resize event.
  - Preserves `apps/hostd/test/cdp-capture-serialization.test.ts` and `tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts` by strictly asserting zero `clip.scale < 1` calls to `Page.captureScreenshot`.

## Commands

```sh
# Run the 20,000-scenario extreme adversarial fuzz suite (default seed 20261202)
node --test tests/simulation/browser-extreme-fuzz-20k.test.ts

# Reproduce with a custom seed
SIM_SEED=20261202 node --test tests/simulation/browser-extreme-fuzz-20k.test.ts

# Run the multi-component live resilience E2E suite
node --test tests/e2e/browser-live-resilience.test.ts

# Verify hygiene & protected-test guardrails
pnpm verify:hygiene
node --test tests/guardrails/repo-hygiene.test.ts
node scripts/verify/test-guard.mjs
```

---

## Layer 5 Extreme Fuzz Matrix (Baseline RED on `b57c25b`)

| Harness | Target Modules | Scenarios | Target Defects | Baseline Status on `b57c25b` |
|---|---|---:|---|---|
| `EXTREME-COORDS-DIAG-5K` | `apps/desktop/src/lib/portalStageCoords.ts`, `apps/desktop/src/lib/browserDiagTelemetry.ts` | 5,000 | `B-LIB-01` | FAIL RED (`ERR_ASSERTION`) |
| `EXTREME-UX-SPACES-5K` | `apps/desktop/src/lib/browserUx.ts`, `apps/desktop/src/lib/browserSpaces.ts` | 5,000 (+25 fresh hydrations) | `B-LIB-01` | FAIL RED (`ERR_ASSERTION`) |
| `EXTREME-MARKUP-ANNOT-5K` | `apps/desktop/src/lib/browserMarkup.ts`, `apps/desktop/src/lib/browserAnnotations.ts` | 5,000 | `B-LIB-01`, `B-UI-01` | FAIL RED (`ERR_ASSERTION`) |
| `EXTREME-ENGINE-CHAOS-5K` | `apps/hostd/src/portal/cdpBrowser.ts`, `apps/hostd/src/aiBrowserEngine.ts`, `apps/desktop/src/lib/browserTabBadges.ts`, `apps/desktop/src/lib/aiBrowserPip.ts` | 5,000 | `B-HOSTD-01`, `B-HOSTD-03`, Dogfood #3, PiP & Tab Badges | FAIL RED (`ERR_ASSERTION`) |
| **Total** | **10 production modules** | **20,000** | **All P0/P1/P2 browser contracts** | **4 / 4 RED (`ERR_ASSERTION`)** |

---

## Harness Contracts & Invariants

### 1. `EXTREME-COORDS-DIAG-5K` (5,000 Scenarios)
- **Inputs**: Adversarial numeric pool (`NaN`, `Infinity`, `-Infinity`, `-0`, `0`, `-1`, `-9999`, `1e-9`, `1e12`, normal viewport dims), 4KB `engine` strings, and secret-bearing URLs/headers (`access_token`, `api_key`, `password`, `sig`, `Bearer`).
- **Invariants**:
  - `computePortalFrameRect`, `stagePointToGuestPoint`, `guestPointToStagePoint`, and `guestRectToStageRect` NEVER return `NaN` or non-finite numbers; `guestRectToStageRect` preserves `width >= 0 && height >= 0`.
  - `trackBrowserStageGeometry` ALWAYS returns finite `fillRatio` in `[0, 1]` and flags any `NaN`, non-finite, or `<= 0` geometry dimension (`stageWidth`, `stageHeight`, `frameWidth`, `frameHeight`, `viewportWidth`, `viewportHeight`) as `anomalous: true`, while healthy full-bleed geometry stays `anomalous: false`.
  - `trackBrowserCursorState` and `formatScenarioReproReport` never crash on huge/non-finite inputs, keep the diagnostic ring buffer bounded `<= 80`, and redact all secret sentinels.

### 2. `EXTREME-UX-SPACES-5K` (5,000 Scenarios + 25 Fresh Hydrations)
- **Inputs**: Adversarial `NaN`/`Infinity`/`-Infinity`/`-0`/`0`/`-10`/`1e12` match counts, limits, timestamps, timezone offsets, and zoom factors; Unicode/IDN/punycode/10KB URLs; unsafe URL schemes; corrupt `localStorage` snapshots (`null`/primitive entries in `s.tabs`, orphan `activeTabId`, missing arrays, truncated JSON); `QuotaExceededError`-throwing `localStorage.setItem` and `SecurityError`-throwing `localStorage.getItem`.
- **Invariants**:
  - `loadInitial` survives `null`/corrupt entries inside `s.tabs` without crashing or wiping valid saved user spaces, strips invalid tab entries, and repairs orphan `activeTabId` values to a valid tab in `space.tabs`.
  - `applyFindInPageResult` emits finite non-negative integers with `0 <= activeMatch <= totalMatches`.
  - `recordHistoryVisit`, `groupHistoryEntriesByDay`, and `clearHistoryRange` (exercising `startOfDayEpochMs`) never propagate `NaN` limits or timezone cutoffs (never returning `[]` on `maxEntries: NaN` and never wiping 10-day-old history on `clearHistoryRange("today", nowMs, NaN)`).
  - `rankOmniboxSuggestions` returns non-empty suggestions with finite scores under `limit: NaN` and `visitCount: NaN`.
  - `normalizeBrowserAddress` never throws and never resolves unsafe schemes to `kind: "navigate"`.
  - `stepZoomFactor` always returns a finite zoom factor in `[0.25, 5]`.
  - Runtime `browserSpaces` mutations survive `QuotaExceededError` with valid `activeTabId` membership.

### 3. `EXTREME-MARKUP-ANNOT-5K` (5,000 Scenarios)
- **Inputs**: 500 consecutive `commitShapes` burst + 5,000 cumulative commits; `startDrawGesture` with `NaN`/`Infinity` coordinates across all 5 drag shape kinds; `scaleShape` with `NaN`/`0`/`-0`/`-5`/`Infinity`/`-Infinity` across all 6 shape kinds; `handleMarkupGlobalKeyDown` with `Escape` + `isComposing: true`; `addPageAnnotation` and `updatePageAnnotation` with 100 oversized `imagePaths` (>4,800 chars each).
- **Invariants**:
  - `commitShapes` caps `doc.past.length <= 200` to prevent unbounded `O(N^2)` undo history growth.
  - `startDrawGesture` rejects shapes containing non-finite points (`gesture === null`).
  - `scaleShape` never produces non-finite coordinates or non-positive stroke width / font size.
  - `handleMarkupGlobalKeyDown` returns `"ignore"` on `Escape` when `isComposing: true` (preserving `browser-markup-bugs.test.ts:879` on `handleTextInputKeyDown`).
  - Both `addPageAnnotation` and `updatePageAnnotation` strictly bound `imagePaths.length <= 20` and individual entry length `<= 2048`.

### 4. `EXTREME-ENGINE-CHAOS-5K` (5,000 State-Machine Chaos Scenarios)
- **Inputs**: Real `CdpSession` instances under adversarial `setViewport(NaN/Infinity/-9999/1953x1314)`, `updateScreencastConfig`, and `dispatchInput(wheel)`; real `AiBrowserEngine` concurrent multi-tab open/close/target-destroy/`agentWorking`-viewport/handoff/takeover/finish sequences; `buildBrowserTabBadgeItems` (0..11 pages); `selectFloatingAiBrowserItems` (CLI unattributed/cross-agent surfacing, native surface occlusion, dismiss, and `agentHandoff` auto re-surface).
- **Invariants**:
  - `CdpSession` never poisons `viewportW`, `viewportH`, `screencastMaxW`, `screencastQuality`, or dispatched CDP mouse/wheel params with `NaN`/`Infinity`, and cleanly recovers on valid `1953x1314` resize (`B-HOSTD-01`).
  - Queued `1953x1314` viewer viewport during `agentWorking` preserves active AI layout while working and flushes on `handoff` / `takeover` (Dogfood #3, zero-conflict contract `#230`).
  - Destroying the last target via `handleTargetDestroyed` tears down the 0-page space and emits `onSpaceClosed` (`B-HOSTD-03`).
  - `buildBrowserTabBadgeItems` returns contiguous 1-based visible pills (`1..min(N, maxVisible)`), exact `overflowCount`, and accurate 1-based `activeIndex`.
  - `selectFloatingAiBrowserItems` surfaces unattributed/cross-agent active spaces, yields on native surface occlusion, hides dismissed spaces while `agentWorking`, and re-surfaces automatically on `agentHandoff`.

---

## Layer 4 Multi-Component E2E Matrix (`tests/e2e/browser-live-resilience.test.ts`)

| Test | Components Wired | Verified Contract | Baseline Status on `b57c25b` |
|---|---|---|---|
| `E2E-1` (Dogfood #2) | Loopback mock CDP WS + `CdpSession` + `AiBrowserEngine` | Synthesized spec-compliant 1280x800 Retina JPEG (>250KB raw / ~491KB b64) -> `captureThumbnail` -> `getStatus({ includePreviews: true })` yields valid JPEG `previewDataUrl` (`<= 120_000` chars) with zero `clip.scale < 1` | FAIL RED (`ERR_ASSERTION`: 491,395 chars > 120,000) |
| `E2E-2a` (Dogfood #3) | Loopback mock CDP WS + `CdpSession` + `AiBrowserEngine` + `PortalManager` | Viewer `1953x1314` viewport resize via `PortalManager.sendInput` during `agentWorking` flushes on `handoff` to `viewportW=1953, viewportH=1314` and sends CDP `Emulation.setDeviceMetricsOverride` | FAIL RED (`ERR_ASSERTION`: `1280 !== 1953`) |
| `E2E-2b` (Dogfood #4) | Loopback mock CDP WS + `CdpSession` + `AiBrowserEngine` | While a slow write op holds `withPageWriteLock`, 10 concurrent read-only hover eval probes (`op: "eval", readOnly: true`) complete immediately without starving | FAIL RED (`ERR_ASSERTION`: `0/10` finished before write release) |
| `E2E-3` (PiP + Badges `1..6`) | Loopback mock CDP WS + `CdpSession` + `AiBrowserEngine` + `PortalManager` + `aiBrowserPip` + `browserTabBadges` | CLI/unattributed `ai-2` opens 3 tabs -> `PortalManager` emits `PortalItem` with 3 `aiBrowserPages` -> `selectFloatingAiBrowserItems` surfaces `ai-2` -> `buildBrowserTabBadgeItems` yields `[1, 2, 3]` -> dismiss hides PiP -> `handoff` re-surfaces PiP automatically | FAIL RED (`ERR_ASSERTION`: missing `PortalItem.aiBrowserPages`) |

---

## Recorded Red Failure Proofs on `b57c25b`

- `EXTREME-COORDS-DIAG-5K`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=EXTREME-COORDS-DIAG-5K iter=0 step=stage-to-guest: stagePointToGuestPoint returned non-finite coordinates`
- `EXTREME-UX-SPACES-5K`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=EXTREME-UX-SPACES-5K iter=0 step=hydrate-null-tabs-survive: loadInitial crashed on null entries in s.tabs and wiped valid saved space`
- `EXTREME-MARKUP-ANNOT-5K`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=EXTREME-MARKUP-ANNOT-5K iter=0 step=undo-cap-500: commitShapes allowed unbounded doc.past undo history (> 200)` (`actual=500`)
- `EXTREME-ENGINE-CHAOS-5K`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=EXTREME-ENGINE-CHAOS-5K iter=0 step=cdp-viewport-nan: CdpSession.setViewport poisoned viewportW/viewportH with NaN/Infinity (B-HOSTD-01)`
- `E2E-1`: `AssertionError [ERR_ASSERTION]: captureThumbnail must post-capture downscale Retina JPEG to <= 120_000 chars (got 491395 chars)`
- `E2E-2a`: `AssertionError [ERR_ASSERTION]: Expected CDP session viewportW to reach 1953 after agentWorking resize + handoff (got 1280)`
- `E2E-2b`: `AssertionError [ERR_ASSERTION]: Read-only hover eval probes starved behind active page write lock (only 0/10 finished before write release)`
- `E2E-3`: `AssertionError [ERR_ASSERTION]: PortalManager must populate PortalItem.aiBrowserPages from space.pages (#222 Slice A)`
