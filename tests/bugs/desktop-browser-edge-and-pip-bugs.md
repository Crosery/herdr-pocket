# Desktop Browser Tab Index Badges (1..6), Top-Right AI Browser PiP, CEF Update UI, Chinese IME & Async Races Bug Ledger

Executable failing-first TDD specification for Desktop Browser UX, visibility, CEF upgrade UI reachability, Chinese IME safety, and async race resilience across `apps/desktop/src/**`:

- **Tab Index Badges & Topbar Summary (`BUG-DESK-BADGE-001`, `BUG-DESK-AIB-001a`, `BUG-DESK-SHELL-001`)**: Missing visible `1..6` numeric tab index strip (`<BrowserTabIndexStrip />`) in `AiBrowserTabPane` and `WorkbenchView` (`WebPane`), missing `1..N` subtab badges and `Mod+Alt+Digit1..Digit9` jump shortcut, missing top-right neutral count badge when only user spaces are open, and missing pulsing dot when AI spaces are running.
- **Top-Right Floating AI Browser PiP (`BUG-DESK-PIP-001`, `BUG-DESK-SHELL-001`)**: AI browser spaces driven via CLI or cross-agent workflows (unattributed `agentKey: undefined` or non-matching `agentKey`) never surface in a workspace-level floating mini-window. `<AiBrowserFloatingPiP />` mounts inside `.v3-main` in `ShellWork.tsx`, anchored top-right (`position: absolute; top: 10px; right: 12px`), uses `<PortalRemoteStage />` without `onViewportChange`, yields cleanly on active native WKWebView/CEF NSView without mutating `overlayStore`, and avoids duplicate PiPs via `excludeAiBrowser` on `<SessionPortalPiP />`.
- **CEF 158 Update UI Reachability (`BUG-DESK-AIB-001b`, `BUG-DESK-CEF-005`)**:
  - CEF upgrade bug #4: `AiBrowserTabPane.tsx` traps `"更新 CEF 158 内核"` inside the `else` branch of `cefReady ? ... : ...` while `cefReady` is true for stale running `0.1.0` engines (`installed && running && needsUpdate`).
  - CEF upgrade bug #5: `PluginsPane.tsx` `handleInstallPlugin` gates CEF runtime installation on possibly-null React state `cefStatus` instead of awaiting fresh `native.cefEngineStatus()`.
- **Chinese IME, Client Dogfood #3/#4/#5 & Async Races (`BUG-DESK-IME-RACE-001`, `B-UI-01..06`)**:
  - `B-UI-01`: Missing `isImeComposingEvent` (`isComposing === true || keyCode === 229`) across pure key helpers (`handleFindKeyAction`, `handleMarkupGlobalKeyDown`) and all 7 UI keyboard handlers (`BrowserFindBar`, `AiBrowserTabPane` omnibox & `cefDialog`, `BrowserParityToolbar`, `BrowserAnnotationOverlay`, `BrowserMarkupOverlay`, `BrowserHistoryPopover`, `useBrowserParityController`).
  - Dogfood #3 client: `AiBrowserTabPane` viewport replay `useEffect` omits `space?.ownership` and imposes a 30s global blackout on transient `portal.input` errors.
  - Dogfood #4 client: `AiBrowserTabPane` `annotate` hover and `pollScroll` lack in-flight single-flight guards, pending-latest coalescing, and `readOnly: true` eval probes.
  - Dogfood #5 client: `PortalRemoteStage` cursor diagnostic dedup key embeds `resolvedRemoteCursor`, spamming `browser.cursor.state` on every `default <-> pointer` hover transition.
  - `B-UI-02..06`: Stale async response overwrites (`AiBrowserTabPane`, `useBrowserParityController`, `CookieImport`), rapid double-click duplicate space creation (`BrowserSpacesHub`), per-frame `<canvas> getImageData` churn on live portal streams (`BrowserSpacesHub`), side effects inside React `setState` updaters (`useBrowserParityController`), and missing `<img> onError` fallback (`BrowserMarkupOverlay`).

## Reproduction Commands

Run from repository root:

```sh
pnpm --dir apps/desktop exec node --import ./test/_loader.mjs --test test/browserTabBadgesAndPip.test.ts test/browserImeAndAsyncRaces.test.ts
node --test tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts
node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts
```

Or via repository verification gates:

```sh
pnpm verify:hygiene
node --test tests/guardrails/repo-hygiene.test.ts
node scripts/verify/test-guard.mjs
```

## Summary

| Bug ID | Severity | Target Files | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `BUG-DESK-BADGE-001` | High | `apps/desktop/src/lib/browserTabBadges.ts` (new); `apps/desktop/src/components/BrowserTabIndexStrip.tsx` (new); `apps/desktop/src/lib/browserUx.ts` | `BUG-DESK-BADGE-001a` + `apps/desktop/test/browserTabBadgesAndPip.test.ts` | Verified Failing |
| `BUG-DESK-PIP-001` | Critical | `apps/desktop/src/lib/aiBrowserPip.ts` (new); `apps/desktop/src/components/AiBrowserFloatingPiP.tsx` (new); `apps/desktop/src/styles/ai-browser-pip.css` (new) | `BUG-DESK-PIP-001a` + `apps/desktop/test/browserTabBadgesAndPip.test.ts` | Verified Failing |
| `BUG-DESK-AIB-001` | High | `apps/desktop/src/components/AiBrowserTabPane.tsx`; `apps/desktop/src/views/WorkbenchView.tsx`; `apps/desktop/src/lib/useBrowserParityController.ts` | `BUG-DESK-AIB-001a`, `BUG-DESK-AIB-001b` | Verified Failing |
| `BUG-DESK-SHELL-001` | High | `apps/desktop/src/shell/ShellWork.tsx`; `apps/desktop/src/views/AgentsView.tsx`; `apps/desktop/src/components/SessionPortalPiP.tsx`; `apps/desktop/src/components/BrowserSpacesHub.tsx`; `apps/desktop/src/styles/browser-hub.css` | `BUG-DESK-SHELL-001a` | Verified Failing |
| `BUG-DESK-CEF-005` | High | `apps/desktop/src/views/settings/PluginsPane.tsx` | `BUG-DESK-CEF-005a` | Verified Failing |
| `BUG-DESK-IME-RACE-001` | Critical | `apps/desktop/src/lib/{browserUx,browserMarkup,useBrowserParityController}.ts`; `apps/desktop/src/components/{BrowserFindBar,AiBrowserTabPane,BrowserParityToolbar,BrowserAnnotationOverlay,BrowserMarkupOverlay,BrowserHistoryPopover,PortalRemoteStage,CookieImport,BrowserSpacesHub}.tsx` | `BUG-DESK-IME-RACE-001a`, `BUG-DESK-IME-RACE-001b` + `apps/desktop/test/browserImeAndAsyncRaces.test.ts` | Verified Failing |

---

## Pinned Shared Contracts

### 1. Pure Tab Badge & Topbar Summary Module (`apps/desktop/src/lib/browserTabBadges.ts`, NEW)

- `export interface BrowserTabBadgeItem { index: number; label: string; title: string; url: string; active: boolean }`
- `export function buildBrowserTabBadgeItems(pages: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>, maxVisible?: number): { visible: BrowserTabBadgeItem[]; overflowCount: number; activeIndex: number; total: number }`
  - Default `maxVisible = 6` (invalid/non-positive/NaN values fall back safely to `6`).
  - Produces 1-based `index` (`1..N`), normalizes omitted `label` (`p1..`), `title` (`""`), `url` (`""`), and `activeIndex` (`0` when empty, active 1-based page or `1` fallback when non-empty).
- `export function countBrowserTopbarSummary(portalItems: ReadonlyArray<any>, hubSpacesByHost: Record<string, ReadonlyArray<any>>, nativeSpaces: ReadonlyArray<any>): { totalSpaces: number; totalPages: number; running: number; handoff: number }`
  - Ignores non-AI-browser portals (`!item.aiBrowserSpaceId`).
  - Deduplicates `${hostId}:${spaceId}` across live portals and hub cache; live portal ownership overrides stale hub cache.
  - Counts native user/AI browser spaces (`tabs.length`) so user-only spaces yield `totalSpaces > 0, running === 0`.

### 2. Compact Numbered Tab Strip (`apps/desktop/src/components/BrowserTabIndexStrip.tsx`, NEW)

- `export interface BrowserTabIndexStripProps { pages: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>; maxVisible?: number; aiWorking?: boolean; onSelectPage?: (page: BrowserTabBadgeItem) => void; compact?: boolean; className?: string }`
- Renders clickable mono pills with `data-tab-index="1".."6"` (even for a 1-page space), active class/ARIA state, `+N` overflow badge when `pages.length > maxVisible`, pulsing AI dot when `aiWorking`, zero emojis, and Pocket tokens only.

### 3. Pure Floating AI Browser PiP Selector (`apps/desktop/src/lib/aiBrowserPip.ts`, NEW)

- `export function selectFloatingAiBrowserItems(input: { portalItems: ReadonlyArray<any>; activeTab?: any; visibleLeaves?: ReadonlyArray<any>; dismissedById?: Record<string, number>; openSeqById?: Record<string, number>; pinnedIds?: ReadonlySet<string>; overlaysOpen?: number; modalOpen?: boolean; nativeSurfaceOccluded?: boolean }): { items: any[]; occludedByNative: boolean }`
- Surfaces any AI browser portal (`Boolean(item.aiBrowserSpaceId)`) with `aiBrowserOwnership === "agentWorking" | "agentHandoff"` (or explicitly in `pinnedIds`) independent of `agentKey`.
- Excludes `(hostId, spaceId)` already visible in `visibleLeaves`, hides when `overlaysOpen > 0 || modalOpen`, yields `{ items: [], occludedByNative: true }` on `nativeSurfaceOccluded: true` without ever importing or mutating `overlayStore`, and re-surfaces dismissed items on `agentHandoff` transition or higher `openSeq`.

### 4. Workspace Top-Right Floating PiP (`apps/desktop/src/components/AiBrowserFloatingPiP.tsx`, NEW)

- Mounted inside `<div className="v3-main">` in `ShellWork.tsx`, anchored top-right (`position: absolute; top: 10px; right: 12px`).
- Renders `<PortalRemoteStage />` strictly **WITHOUT `onViewportChange`**, `<BrowserTabIndexStrip />` (`1..6` clickable page pills), active title/URL, status pill (`AI 操作中` / `等你接管`), and 1-click actions (`展开标签`, `接管`, `收起`, `关闭浮窗`), with zero emojis and zero native form controls.

### 5. Subtab Jump Shortcut & IME Guard (`apps/desktop/src/lib/browserUx.ts`)

- `matchBrowserShortcut` maps `Mod+Alt+Digit1..Digit9` (using `event.code` so macOS Option symbols work; guarded by `!isEditableTarget` and `!shiftKey`) to `"browser.selectSubTab:1"`..`"browser.selectSubTab:9"` with zero collision on `Mod+1..9`.
- `export function isImeComposingEvent(e: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean` returns `true` when `isComposing === true` or `keyCode === 229` (on either `e` or `e.nativeEvent`).

---

## Protected-Test Compatibility Notes

All new tests and Phase 2 fixes preserve existing protected suites under `node scripts/verify/test-guard.mjs`:

1. `tests/bugs/browser-markup-bugs.test.ts:879`: preserves `handleTextInputKeyDown({ key: "Escape", isComposing: true }) === "cancel"`; Chinese IME Escape protection is enforced via `handleMarkupGlobalKeyDown(..., { isComposing: true | keyCode: 229 }) -> "ignore"` and early-return `isImeComposingEvent(e)` in `BrowserMarkupOverlay.tsx` (`handleTextKeyDown` & window `onKeyDown`) before calling `handleTextInputKeyDown`.
2. `apps/desktop/test/portalAndToolUpdates.test.ts`: preserves strict `filterVisiblePortalItems` `agentKey` matching, zero `WorkspacePortalOverlay` / `workspaceWide` in `ShellWork.tsx` and `SessionPortalPiP.tsx`, zero `!it.agentKey` in `SessionPortalPiP.tsx`, and existing `.session-portal-pip` rules in `app.css`.
3. `apps/desktop/test/browserSpacesHub.test.ts` & `tests/bugs/browser-space-yellow-thumb-bugs.test.ts`: preserves clean `.bhub-preview` (no `bhub-pages-chip` / `bhub-host-tag`), `· 2页`, `</button><div class="bhub-card-actions">`, `countBrowserAgentSpacesFromKey`, zero `openAiBrowserTab(` in `DesktopShell.tsx`, and static `previewDataUrl` `<canvas>` validation while skipping `<canvas>` pixel reads on live portal frames (`liveFrameSrc`).
4. `apps/desktop/test/uiGuardrails.test.ts`: zero emojis and zero raw native `<select>` / `<input type="checkbox">` / `window.confirm` across all new and edited components.
