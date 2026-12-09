# Bug Repro Ledger: Long-Run `Cmd+T` Progressive Slowdown & Memory Growth (v0.3.13-beta.2)

- **Observed Symptom**: After running Desktop for several hours with ~35–40 tabs/agents, `Cmd+T` degraded from millisecond response to ~900–1,600ms locally (`opt=792–1028ms`, `rpc=10–18ms`, `attach=858–1113ms`, `frameMaxMs=1024ms`) and ~2.1–3.0s remotely, while `WebKit.WebContent` climbed to 1.3–1.7 GB RSS and ~26% idle CPU.
- **Root-Cause Commits & Authors**:
  - `1cc0acfb` (`Crosery`): `createStore.set()` unconditionally replaced state and broadcast to every subscriber even on no-op patches, while `DesktopShell` subscribed directly to `liveStore.agents` / `devices` / `spaces` / `tabs`.
  - `63d75e41` (`Crosery`): `ShellMain` kept up to 64 logical tabs simultaneously mounted in the live DOM, causing O(N) live DOM nodes, xterm instances, `ResizeObserver` callbacks, and `DOMTimer` sweeps over long sessions.
  - `d513469e` (`Crosery`): `ShellTabs` ran synchronous `getBoundingClientRect()` FLIP loops across every tab chip and `scrollIntoView()` on every `Cmd+T` tail-append.
  - `f4a3e7ec` (`Crosery`): `TerminalSurface` eagerly allocated `ImageAddon({ storageLimit: 32 })` per terminal, ran redundant `fitAddon.fit()` reflows on open/attach, and kept `scheduleOrphanVirtualNudge` `DOMTimer` + `ResizeObserver` active on hidden tabs.
  - `9d1feef` (`Crosery`): Hidden ChatUI panes retained heavy DOM trees and live streams for 2–3 minutes before hibernating.
  - `apps/hostd/src/host.ts`: `herdr` window-closed probe backoff (`3s`), uncached `herdr.refreshWorkspaces()` during `spaces.list`, and burst `refreshPostCreate()` fan-out.
- **Automated Regression Suite**: [v0313-cmdt-longrun-perf-o1-bugs.test.ts](./v0313-cmdt-longrun-perf-o1-bugs.test.ts)
- **Invariants Locked Permanently**:
  1. `createStore.set()` emits zero notifications on no-op patches; `getAgentByKeyIndex()` caches O(1) `Map` per `agentsByHost` identity via `WeakMap`.
  2. `selectHotMountedTabIds()` bounds live mounted DOM tabs to `<= MAX_HOT_MOUNTED_AGENT_TABS` (`8`) + `<= MAX_HOT_MOUNTED_NON_AGENT_TABS` (`6`) across arbitrary 1..100+ tab churn while always mounting `activeId` and preserving 64-tab logical history.
  3. `shouldSkipTabStripFlip()` skips synchronous FLIP reflows on `Cmd+T` tail-append, tail-remove, and large strips (`> 20`), while preserving mid-bar drag-reorder animations (`<= 20`).
  4. Passive `recordActiveTerminalPaneBox` / `getCachedActiveTerminalPaneBox` serves `measureTerminalGrid()` with zero forced DOM reflow and invalidates cleanly on viewport resize.
  5. `perf.cmd_t` reports `jsCommitMs` + `hostSpawnMs` and never marks `first_paint_timeout` as `ok: true`.
  6. Source guardrails enforce zero root `DesktopShell` `liveStore.use` subscriptions, lazy `ImageAddon`, active-only hidden terminal timers/ResizeObservers, container-local tab scroll, and `hostd` backoff/TTL/coalescing constants.
