# Browser Space <-> Instance 1:1 Parity Bug Ledger (`B-BSP-01`..`B-BSP-06`)

Executable failing-first TDD bug ledger and contract suite locking strict 1:1 parity between open browser instances (`WebTab` / `AiBrowserTab` / split leaves), `BrowserSpace` records, the desktop topbar `浏览器` badge (`+1` per distinct user or AI browser instance), `BrowserSpacesHub` live aggregation (eliminating false `0 个浏览器空间`), and Desktop <-> `hostd` `plugins.aiBrowser` config synchronization (eliminating false `尚未开启 AI 浏览器引擎` banners).

## Reproduction Commands

Run standalone from the repository root (zero external loader required):

```sh
node --test tests/bugs/browser-space-instance-parity-bugs.test.ts
```

Run the paired desktop unit & real React SSR suite from `apps/desktop`:

```sh
pnpm --dir apps/desktop exec node --test test/browserSpaceInstanceParity.test.ts
```

Run with the standard desktop test runner loader (CI / `pnpm --dir apps/desktop test` parity):

```sh
pnpm --dir apps/desktop exec node --import ./test/_loader.mjs --test test/browserSpaceInstanceParity.test.ts
```

Every test case in both suites fails strictly on `AssertionError [ERR_ASSERTION]` on unmodified HEAD (zero syntax, import, or module-resolution errors).

## Summary

| Bug ID | Area | Target Files | Core Invariant | Status |
| --- | --- | --- | --- | --- |
| `B-BSP-01` | 1:1 Space Binding on `openWebTab` | `apps/desktop/src/shell/shellStore.ts`, `apps/desktop/src/lib/browserSpaces.ts` | `openWebTab(url, title, opts)` binds a non-empty `browserSpaceId` onto the created `WebTab` and registers a matching user `BrowserSpace` in `browserSpacesStore` (with tab URL & title), preserving `void` return and `spaceKey` scoping. | Verified Failing |
| `B-BSP-02` | Multi-Place Display Deduplication (1:1) | `apps/desktop/src/lib/browserTabBadges.ts`, `apps/desktop/src/components/BrowserSpacesHub.tsx` | Displaying the same native `browserSpaceId` or same AI `hostId:spaceId` across 2 workspaces + a split pane counts as **1** space (not 2 or 3) in both `countBrowserTopbarSummary(..., openShellTabs)` and `BrowserSpacesHub` SSR output; opening a second distinct instance increments `1 -> 2` (`+1`). | Verified Failing |
| `B-BSP-03` | Topbar Badge `+1` for Every User or AI Instance | `apps/desktop/src/lib/browserTabBadges.ts`, `apps/desktop/src/shell/ShellWork.tsx` | Opening any `ai-browser` tab (even with empty `hostd` cache) or `web` tab increments `countBrowserTopbarSummary([], {}, [], tabs).totalSpaces` to `1`; `ShellWork.tsx` passes `tabs` to `countBrowserTopbarSummary(...)` and displays total spaces (`Math.max(totalSpaces, running)`) even while `browserRunningCount > 0`. | Verified Failing |
| `B-BSP-04` | Zero False `0 个浏览器空间` in Hub | `apps/desktop/src/components/BrowserSpacesHub.tsx` | `<BrowserSpacesHub />` synthesizes deduplicated entries from open `shellStore.tabs` (`ai-browser` & `web` tabs/split leaves) when `browserHubCacheStore` / `browserSpacesStore` are empty, never rendering `0 个浏览器空间` while a browser tab is open. | Verified Failing |
| `B-BSP-05` | Zero False `尚未开启 AI 浏览器引擎` Banner | `apps/desktop/src/components/BrowserSpacesHub.tsx` | When local host (`localHostIdStore`) has an open local `ai-browser` tab or `clientConfigStore` has `plugins.aiBrowser: true`, stale `enabledByHost[localHostId] === false` does not show `尚未开启 AI 浏览器引擎` for that local host; remote hosts with `enabledByHost[remoteId] === false` and explicit `disabledHostNames` overrides still show the banner. | Verified Failing |
| `B-BSP-06` | Desktop <-> `hostd` Config Sync (Zero Split-Brain) | `apps/desktop/src/views/settings/PluginsPane.tsx`, `apps/desktop/src/components/AiBrowserTabPane.tsx` | `PluginsPane.tsx` (`handleInstallCefRuntime`, `handleStartCefRuntime`, `handleOpenAiBrowser`) and `AiBrowserTabPane.tsx` (`boot`, `handleInstallCefInline`) auto-sync `plugins.aiBrowser = true` so Desktop never runs CEF/AI browser while `hostd` stays `plugins.aiBrowser: false`. | Verified Failing |

---

## Root-Cause Diagnosis

### `B-BSP-01`: Orphan `WebTab` Without `browserSpaceId` (`apps/desktop/src/shell/shellStore.ts`)

- In `apps/desktop/src/shell/shellStore.ts` (`openWebTab`, lines 1694-1719), calling `openWebTab("https://docs.example.com", "Docs")` without `opts.browserSpaceId` creates a `WebTab` with `browserSpaceId === undefined` and never registers a corresponding `BrowserSpace` in `browserSpacesStore`.
- As a result, native web tabs opened from the `+` menu (`新建原生网页标签`), dragged out from panels, launched from file preview `openInBrowserUrl`, or opened via command palette (`打开网页`) are invisible to `browserSpacesStore`, `BrowserSpacesHub`, and the topbar `浏览器` badge.
- **Required Fix**: When `opts?.browserSpaceId` is omitted (or absent from `browserSpacesStore`), `openWebTab` must create/register a matching user `BrowserSpace` in `browserSpacesStore` recording the URL and title, bind its `id` as `browserSpaceId` (and bind `webId` to its active tab id) on the created `WebTab`, while keeping `openWebTab`'s `void` return type and `spaceKey` scoping intact.

### `B-BSP-02`: Missing Canonical Space Deduplication Across Open Tabs & Split Panes (`apps/desktop/src/lib/browserTabBadges.ts`, `apps/desktop/src/components/BrowserSpacesHub.tsx`)

- In `apps/desktop/src/lib/browserTabBadges.ts` (`countBrowserTopbarSummary`, lines 116-210), the function accepts only 3 arguments (`portalItems`, `hubSpacesByHost`, `nativeSpaces`) and ignores open workbench tabs/split leaves.
- When a single browser space is displayed in multiple places (Workspace A tab, Workspace B tab, and a split pane in Workspace C), both `countBrowserTopbarSummary(..., openShellTabs)` and `BrowserSpacesHub` must deduplicate all views of the same instance to **1** space using canonical space keys:
  - AI browser (`kind === "ai-browser"`): `${hostId}:${spaceId}` (deduplicated across `openShellTabs`, `portalItems`, and `hubSpacesByHost`).
  - Native web (`kind === "web"`): `browserSpaceId` when non-empty (deduplicated across `openShellTabs` and `nativeSpaces`), falling back to `web:${tab.id}` for legacy unbound web tabs.
- Opening a second distinct browser instance must increment `totalSpaces` from `1 -> 2` (`+1`).

### `B-BSP-03`: Topbar Badge Stuck at `0` or Stalled at `browserRunningCount` (`apps/desktop/src/shell/ShellWork.tsx`, `apps/desktop/src/lib/browserTabBadges.ts`)

- In `apps/desktop/src/shell/ShellWork.tsx` (lines 699-707), `countBrowserTopbarSummary` is invoked with only 3 arguments — `tabs` (`shellStore.tabs`) is neither passed nor listed in the `useMemo` dependency array. Opening an `ai-browser` tab while `hostd` cache is empty or `plugins.aiBrowser` was off leaves the badge at `0`.
- In `apps/desktop/src/shell/ShellWork.tsx` (lines 1131-1147), when `browserRunningCount > 0`, the badge renders `{browserRunningCount}` instead of total spaces (`Math.max(browserTopbarSummary.totalSpaces, browserRunningCount)`). If an AI agent runs 1 space and the user opens 1 additional user space, the badge remains stuck at `1` instead of showing `2`.

### `B-BSP-04`: `BrowserSpacesHub` Renders `0 个浏览器空间` While Browser Tabs Are Open (`apps/desktop/src/components/BrowserSpacesHub.tsx`)

- In `apps/desktop/src/components/BrowserSpacesHub.tsx` (`allEntries`, lines 671-755), `BrowserSpacesHub` never subscribes to `shellStore.tabs`. When `browserHubCacheStore.spacesByHost` is empty and `browserSpacesStore.spaces` is empty, an open `ai-browser` tab (e.g. `host-a:ai-1`, title `示例视频站`) or open `web` tab yields `0 个浏览器空间` in the Hub.
- Additionally, line 1582 gates Node SSR direct dialog rendering on `if (previewSpaces !== undefined && typeof document === "undefined")`. Removing `previewSpaces !== undefined &&` (`if (typeof document === "undefined")`) enables real Node SSR verification of `<BrowserSpacesHub />` reading live stores without changing browser/Tauri runtime behavior (`typeof document === "object"`).

### `B-BSP-05`: False `尚未开启 AI 浏览器引擎` Banner When Local AI/CEF Browser Is Active (`apps/desktop/src/components/BrowserSpacesHub.tsx`)

- In `apps/desktop/src/components/BrowserSpacesHub.tsx` (`disabledHosts`, lines 757-762), every online host with `cache.enabledByHost[h.id] === false` is unconditionally placed into the `尚未开启 AI 浏览器引擎` banner.
- When Desktop has an active local `ai-browser` tab on `localHostId` OR `clientConfigStore` already has `plugins.aiBrowser === true`, showing `尚未开启 AI 浏览器引擎` for the local host contradicts reality and creates a confusing nag banner.
- Legitimate remote hosts (`h.id !== localHostId`) with `enabledByHost[h.id] === false` and no open `ai-browser` tab on that host must continue appearing in the banner, and the explicit `disabledHostNames` override prop must continue taking precedence.

### `B-BSP-06`: Desktop <-> `hostd` Config Split-Brain on CEF/AI Browser Actions (`apps/desktop/src/views/settings/PluginsPane.tsx`, `apps/desktop/src/components/AiBrowserTabPane.tsx`)

- In `apps/desktop/src/views/settings/PluginsPane.tsx` (lines 311-353), `handleInstallCefRuntime`, `handleStartCefRuntime`, and `handleOpenAiBrowser` install/start CEF or open an `ai-browser` tab without syncing `plugins.aiBrowser = true` (`setConfig("plugins.aiBrowser", true)` / `syncAiBrowserState(true)`).
- In `apps/desktop/src/components/AiBrowserTabPane.tsx` (`boot` lines 642-661 and `handleInstallCefInline` lines 1470-1481), starting or installing local CEF does not auto-sync `setConfig("plugins.aiBrowser", true)` when `plugins.aiBrowser` is currently `false`.
- As a result, Desktop can actively run local CEF and open AI browser tabs while `hostd` continues reading `plugins.aiBrowser: false` from `config.json`, causing empty `browser.status` space lists and false engine-disabled banners.

---

## Protected-Test Compatibility Contracts

Fixes passing this suite MUST preserve all existing protected test suites without modifying any protected test file:

1. `apps/desktop/test/browserTabBadgesAndPip.test.ts` and `tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts`:
   - `countBrowserTopbarSummary(portalItems, hubSpacesByHost, nativeSpaces, openShellTabs?)` must remain 100% 3-arg backward-compatible.
   - `ShellWork.tsx` must retain `.is-neutral` and `.bhub-nav-pulse` badge classes.
2. `apps/desktop/test/browserSpacesHub.test.ts` and `tests/bugs/browser-spaces-hub-layout-bugs.test.ts`:
   - `BrowserSpacesHub` `previewSpaces` and `disabledHostNames` override props must continue working identically.
   - Card structure (`<article class="bhub-card ..."><button type="button" class="bhub-card-main">...</button><div class="bhub-card-actions">...</div></article>`), zero emoji, and Pocket primitive guardrails must remain intact.
3. `apps/desktop/test/shellTabsScope.test.ts` and `apps/desktop/test/splitAndSpaceTabs.test.ts`:
   - `openWebTab(url, title, opts)` must continue returning `void` and preserving `spaceKey` scoping.
4. `tests/bugs/desktop-browser-edge-and-pip-bugs.test.ts`:
   - `PluginsPane.handleInstallPlugin` must retain its fresh `native.cefEngineStatus()` await guard (`BUG-DESK-CEF-005a`).
