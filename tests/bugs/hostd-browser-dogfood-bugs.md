# Hostd AI Browser Dogfood & Edge-Case Bug Ledger

Executable failing-first TDD specification for hostd CDP session, AI browser engine concurrency/lifecycle, portal page-list streaming, and browser doctor defects discovered during live dogfooding and adversarial edge-case audits:

- **Dogfood #2 (`BUG-HOSTD-DOGFOOD-002`)**: Large Retina JPEG screenshots (`> 200KB`) captured by `CdpSession.captureThumbnail()` exceed `MAX_PREVIEW_DATA_CHARS` (`120_000`) and get silently dropped to `undefined` in `AiBrowserEngine`, leaving Hub preview cards empty. Post-capture JPEG downscaling via `apps/hostd/src/portal/thumbResize.ts` (`downscaleJpegToFit`) MUST shrink output to `<= 120_000` data-URL chars **without** ever passing `clip` or `clip.scale < 1` to `Page.captureScreenshot` (preserving `tests/bugs/ai-browser-stage-cursor-parity-bugs.test.ts` and `apps/hostd/test/cdp-capture-serialization.test.ts`).
- **Dogfood #3 (`BUG-HOSTD-DOGFOOD-003`)**: CDP/CEF AI Browser viewports stay stuck at `1280x820` on `1953x1314+` desktop stages due to two hostd causes:
  1. `CdpSession.setViewport()` silently returns early when `managedExternally === true` instead of forwarding `POST /v1/tabs/{tabId}/resize` to the attached standalone CEF control server and updating `viewportW`/`viewportH`.
  2. `AiBrowserEngine.dispatchPortalInput()` drops `type: "viewport"` events during `sp.ownership === "agentWorking"` without queuing them. Per the zero-conflict contract preserving protected test `apps/hostd/test/aiBrowserEngine.test.ts:1730-1760`, `dispatchPortalInput` MUST keep zero immediate `sess.dispatchInput` calls during `agentWorking`, record the latest `pendingViewport`, and flush it onto the active session immediately on `takeover`, `handoff`, and human click auto-takeover.
- **Dogfood #4 (`BUG-HOSTD-DOGFOOD-004`)**: `browser.act({ op: "eval", readOnly: true, expression })` probes (used by hover/scroll inspection) currently acquire `withPageWriteLock`, piling up behind slow writes and starving interactive clicks/status/input. Read-only eval probes MUST bypass `withPageWriteLock` while standard mutating `op: "eval"` (without `readOnly: true`) continues to enforce `withPageWriteLock` and `TAKEN_OVER`.
- **Dogfood #5 (`BUG-HOSTD-DOGFOOD-005`)**: `runBrowserDoctor()` fetches `/v1/browser/status` (which already reports `chromePath: "herdr-pocket-cef (158.0.6)"`) and discards `st.chromePath`, falling back to `findChromiumBinary()` and failing to report standalone CEF 158 as the active engine.
- **`B-HOSTD-01`**: `NaN` / `Infinity` inputs to `CdpSession.setViewport()`, `updateScreencastConfig()`, and `dispatchInput({ type: "wheel" | "pointer" })` permanently poison `viewportW`, `viewportH`, `viewportDpr`, `screencastMaxW`, `screencastQuality`, and `pendingWheel`.
- **`B-HOSTD-02`**: `CdpSession.close()` leaves active `waitForResponse()` promises hanging until timeout (up to 60s) and leaves `eventTaps`, `pendingMove`, and `pendingWheel` uncleared; synchronous `ws.send()` throws inside `cdp()` leak entries in `pending` and their timeout timers.
- **`B-HOSTD-03`**: Four `AiBrowserEngine` concurrency and lifecycle defects:
  - `(a)` Non-human `op === "wait"` holds `withPageWriteLock` for up to 60s, starving concurrent operations and close.
  - `(b)` `op === "upload"` passes raw `@e1` snapshot refs straight to `DOM.querySelector`, failing instead of resolving via `resolveSelector`.
  - `(c)` `teardownSpace()` deletes `popupWaiters` without rejecting active `waitForPopup()` promises.
  - `(d)` `handleTargetDestroyed()` retains a zombie 0-page space, keeps stale `lastPreviewDataUrl`, and omits `onSpaceClosed`.
- **`B-HOSTD-04`**: `PortalManager.pruneItems()` evicts items above `MAX_PORTAL_ITEMS` without cleaning `aiBrowserSessionByPortal`, `aiBrowserNetEmitAt`, `autoWindowMeta`, `inputMoveInFlight`, and `inputMoveQueued`.
- **`B-HOSTD-05`**: `CdpSession.navigateTo()` does not trim whitespace, turns `javascript:alert(1)` into `https://javascript:alert(1)`, and permits arbitrary `about:*` schemes (`about:srcdoc`, `about:config`) instead of allowing only `about:blank`.
- **Slice A (`SLICE-A-PORTAL-PAGES`)**: `PortalItem` lacks optional `aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>`, `PortalManager.onSpaceChanged` does not emit `aiBrowserPages` or detect background tab changes in `structuralChanged`, and `existing.agentKey` is never updated when a new non-empty `agentKey` takes over.

All tests in this ledger and the paired L2 hostd suites fail strictly on `AssertionError [ERR_ASSERTION]` on commit `b57c25b`.

## Reproduction Commands

Run directly from repository root (zero external loader flags required):

```sh
node --test apps/hostd/test/cdp-browser-edge-cases.test.ts \
  apps/hostd/test/ai-browser-engine-races.test.ts \
  apps/hostd/test/portalAiBrowserPages.test.ts \
  tests/bugs/hostd-browser-dogfood-bugs.test.ts
```

Or through package and PR verification gates:

```sh
pnpm --filter @herdr-pocket/hostd test
pnpm verify:pr
```

## Summary

| Bug ID | Severity | Target Files | L2 / L3 Test Cases | Status |
| --- | --- | --- | --- | --- |
| `BUG-HOSTD-DOGFOOD-002` | Critical | `apps/hostd/src/portal/thumbResize.ts` (new); `apps/hostd/src/portal/cdpBrowser.ts` | `DOGFOOD-002a`, `DOGFOOD-002b`, L3 `BUG-HOSTD-DOGFOOD-002` | Verified Failing |
| `BUG-HOSTD-DOGFOOD-003` | Critical | `apps/hostd/src/portal/cdpBrowser.ts`; `apps/hostd/src/aiBrowserEngine.ts` | `DOGFOOD-003 (CDP/CEF)`, `DOGFOOD-003 (Engine)`, L3 `BUG-HOSTD-DOGFOOD-003` | Verified Failing |
| `BUG-HOSTD-DOGFOOD-004` | High | `packages/protocol/src/index.ts`; `apps/hostd/src/aiBrowserEngine.ts` | `DOGFOOD-004`, L3 `BUG-HOSTD-DOGFOOD-004` | Verified Failing |
| `BUG-HOSTD-DOGFOOD-005` | Medium | `apps/hostd/src/browserPlugin.ts` | `DOGFOOD-005`, L3 `BUG-HOSTD-DOGFOOD-005` | Verified Failing |
| `B-HOSTD-01` | Critical | `apps/hostd/src/portal/cdpBrowser.ts` | `B-HOSTD-01`, L3 `B-HOSTD-01 & B-HOSTD-02 & B-HOSTD-05` | Verified Failing |
| `B-HOSTD-02` | High | `apps/hostd/src/portal/cdpBrowser.ts` | `B-HOSTD-02a`, `B-HOSTD-02b`, L3 `B-HOSTD-01 & B-HOSTD-02 & B-HOSTD-05` | Verified Failing |
| `B-HOSTD-03` | High | `apps/hostd/src/aiBrowserEngine.ts` | `B-HOSTD-03a` .. `B-HOSTD-03d`, L3 `B-HOSTD-03` | Verified Failing |
| `B-HOSTD-04` | High | `apps/hostd/src/portal/index.ts` | `B-HOSTD-04`, L3 `B-HOSTD-04 & SLICE-A-PORTAL-PAGES` | Verified Failing |
| `B-HOSTD-05` | Medium | `apps/hostd/src/portal/cdpBrowser.ts` | `B-HOSTD-05`, L3 `B-HOSTD-01 & B-HOSTD-02 & B-HOSTD-05` | Verified Failing |
| `SLICE-A-PORTAL-PAGES` | High | `packages/protocol/src/index.ts`; `apps/hostd/src/portal/index.ts` | `SLICE-A-01`, `SLICE-A-02`, `SLICE-A-03`, L3 `B-HOSTD-04 & SLICE-A-PORTAL-PAGES` | Verified Failing |

---

## Pinned Shared Contracts

### 1. Post-Capture JPEG Resizer (`apps/hostd/src/portal/thumbResize.ts`, NEW)

- `export function downscaleJpegToFit(jpegBytes: Buffer, maxWidth: number, maxDataUrlChars: number, quality?: number): Buffer`
- Accepts a valid JPEG `Buffer`, downscales post-capture so output pixel width `<= maxWidth` and `data:image/jpeg;base64,${out.toString("base64")}`.length `<= maxDataUrlChars` (stepping quality down if needed).
- `CdpSession.captureThumbnail()` MUST continue calling `Page.captureScreenshot` with NO `clip` parameter (zero `clip.scale < 1` Emulation corruption) and run large captures through `downscaleJpegToFit()`.

### 2. Managed-External CEF Resize & Pending Viewport Queue (Zero-Conflict with Existing Protected Tests)

- `CdpBrowserPool` attaches CEF resize metadata/callback when opening a shared CEF tab (`skipDeviceMetricsOverride: true`), so `CdpSession.setViewport(width, height, dpr)` forwards `POST /v1/tabs/{tabId}/resize` with Bearer auth and updates `viewportW` / `viewportH` without calling CDP `Emulation.setDeviceMetricsOverride`.
- `AiBrowserEngine.dispatchPortalInput(spaceId, { type: "viewport", width, height, dpr })` during `sp.ownership === "agentWorking"` preserves `apps/hostd/test/aiBrowserEngine.test.ts:1730-1760` (does NOT call `sess.dispatchInput` immediately), stores the latest viewport in `sp.pendingViewport`, and flushes it onto the active session immediately on `takeover`, `handoff`, and human click auto-takeover.

### 3. Read-Only Eval Probe (`browser.act` `readOnly?: boolean`)

- `packages/protocol/src/index.ts` adds optional `readOnly?: boolean` on `RpcMethods["browser.act"]["params"]`.
- `AiBrowserEngine` bypasses `withPageWriteLock` when `op === "eval"` and `params.readOnly === true`, while preserving `withPageWriteLock` and `TAKEN_OVER` freeze enforcement on normal mutating `op === "eval"`.

### 4. Protocol Live Page List on `PortalItem`

- `packages/protocol/src/index.ts` adds optional `aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>` on `PortalItem`.
- `PortalManager.onSpaceChanged` populates `aiBrowserPages` on both `opened` and `updated` events, includes page-list changes in `structuralChanged` (so closing or updating a background tab emits an update), and updates `existing.agentKey` whenever a new non-empty `agentKey` takes over.

---

## Detailed Defect Ledger

### BUG-HOSTD-DOGFOOD-002 (Critical): Retina `captureThumbnail` > 120KB silently dropped to `undefined`
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1196-1233`; `apps/hostd/src/aiBrowserEngine.ts:765-784,1252-1264`
- **Expected**: `captureThumbnail(560, 54)` passes NO `clip` to `Page.captureScreenshot` and post-downscales via `downscaleJpegToFit` to a valid JPEG data URL with `length <= 120_000`.
- **Actual**: Full Retina surface JPEG (`> 200KB` raw / `> 270KB` base64) is returned unscaled and rejected by `MAX_PREVIEW_DATA_CHARS`.

### BUG-HOSTD-DOGFOOD-003 (Critical): CEF/CDP viewport stuck at `1280x820` on wide desktop stages
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1463-1493,2217-2238`; `apps/hostd/src/aiBrowserEngine.ts:1174-1224,1769-1828`
- **Expected**: CEF-managed sessions forward `setViewport` to `/v1/tabs/{tabId}/resize` and update `viewportW`/`viewportH`; `dispatchPortalInput` queues `pendingViewport` during `agentWorking` and flushes it immediately on `takeover`, `handoff`, and human auto-takeover.
- **Actual**: `managedExternally` returns early at `cdpBrowser.ts:1464`, and `dispatchPortalInput` discards `viewport` input while `agentWorking`.

### BUG-HOSTD-DOGFOOD-004 (High): Read-only eval probes block behind `withPageWriteLock`
- **Location**: `apps/hostd/src/aiBrowserEngine.ts:156-171,2806-2828`
- **Expected**: `browser.act({ op: "eval", readOnly: true, expression })` runs without waiting on `withPageWriteLock`.
- **Actual**: All `op === "eval"` calls serialize behind `withPageWriteLock`.

### BUG-HOSTD-DOGFOOD-005 (Medium): `runBrowserDoctor` ignores standalone CEF 158 reported by status bridge
- **Location**: `apps/hostd/src/browserPlugin.ts:622-669`
- **Expected**: Preserve `st.chromePath` (`"herdr-pocket-cef (158.0.6)"`) from `/v1/browser/status` (or local `engine.getStatus()`) and report standalone CEF 158 as the active engine in `chromePath` and `note`.
- **Actual**: `st.chromePath` is discarded and overwritten by `findChromiumBinary()`.

### B-HOSTD-01 (Critical): `NaN`/`Infinity` permanently poisons `CdpSession` state
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1463-1507,1596-1630`
- **Expected**: Non-finite viewport dimensions, DPR, screencast options, pointer coordinates, and wheel deltas are rejected or sanitized without mutating valid state or emitting `null`/`NaN` over CDP.
- **Actual**: `Math.min(..., Math.max(..., Math.round(NaN)))` writes `NaN` into `viewportW/H/Dpr`, `screencastMaxW/Quality`, and `pendingWheel`.

### B-HOSTD-02 (High): `CdpSession.close()` hangs `waitForResponse` and sync `ws.send()` throws leak `pending` timers
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:709-729,1447-1461,1651-1684`
- **Expected**: `close()` immediately rejects active `waitForResponse` promises and clears `eventTaps`, `pendingMove`, and `pendingWheel`; synchronous `ws.send()` throws inside `cdp()` delete the `pending` entry and clear its timer immediately.
- **Actual**: `networkWatchers.clear()` strands `waitForResponse` until timeout; `eventTaps`/`pendingMove`/`pendingWheel` remain populated; `ws.send()` throw leaks `pending` map entry and timer.

### B-HOSTD-03 (High): `AiBrowserEngine` wait lock starvation, `@e1` upload failure, leaked `popupWaiters`, and zombie 0-page space
- **Location**: `apps/hostd/src/aiBrowserEngine.ts:166-171,971-981,1073-1088,1361-1390,2226-2242,2806-2828`
- **Expected**: Non-human `op === "wait"` runs outside `withPageWriteLock`; `op === "upload"` resolves `@eN` refs via `resolveSelector`; `teardownSpace()` rejects pending `popupWaiters`; `handleTargetDestroyed()` tears down 0-page spaces, clears `lastPreviewDataUrl`, and emits `onSpaceClosed`.
- **Actual**: `wait` holds write lock up to 60s; `upload` passes raw `@e1` to `DOM.querySelector`; `teardownSpace` drops `popupWaiters` silently; `handleTargetDestroyed` leaves zombie 0-page space with stale preview.

### B-HOSTD-04 (High): `PortalManager.pruneItems()` leaks auxiliary portal maps
- **Location**: `apps/hostd/src/portal/index.ts:584-593`
- **Expected**: Evicting an item in `pruneItems()` deletes its entries from `aiBrowserSessionByPortal`, `aiBrowserNetEmitAt`, `autoWindowMeta`, `inputMoveInFlight`, and `inputMoveQueued`.
- **Actual**: Only `items` and `browser` are cleaned; all 5 auxiliary structures retain evicted IDs indefinitely.

### B-HOSTD-05 (Medium): `CdpSession.navigateTo()` scheme and whitespace bypass
- **Location**: `apps/hostd/src/portal/cdpBrowser.ts:1018-1027`
- **Expected**: Trim whitespace before validation, reject unsafe/empty schemes (`javascript:`, `data:`, `vbscript:`, non-blank `about:*`), allow `about:blank`, and safely upgrade bare hostnames to `https://`.
- **Actual**: Untrimmed URLs and `javascript:...` get prefixed with `https://`; arbitrary `about:*` schemes pass through unvalidated.

### SLICE-A-PORTAL-PAGES (High): Missing `PortalItem.aiBrowserPages` live page list and stale `agentKey`
- **Location**: `packages/protocol/src/index.ts:1594-1623`; `apps/hostd/src/portal/index.ts:254-340`
- **Expected**: `PortalItem` defines optional `aiBrowserPages`, `PortalManager.onSpaceChanged` populates it and tracks page-list diffs in `structuralChanged`, and refreshes `existing.agentKey` on non-empty takeover.
- **Actual**: `aiBrowserPages` is absent, background tab close emits no update, and `existing.agentKey` stays pinned to the first agent.
