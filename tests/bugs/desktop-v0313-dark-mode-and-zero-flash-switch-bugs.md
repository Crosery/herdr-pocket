# v0.3.13 Dark Mode Terminal Sync (OSC 10/11 + Mode 2031) & Zero-Flash Click Switching

## B-DARK-01: Terminal stays light inside Dark Mode shell & TUI apps cannot detect Dark Mode
- **Symptom**: Switching DOM `data-theme="dark"` (or activating a dark-only theme pack) could leave `TerminalSurface` stuck on a bright white `#ffffff` background, and TUI applications (Claude Code, Codex, OpenCode, Neovim, Bubble Tea) inside the terminal had no OSC 10/11 or DEC Mode 2031 signal to switch into Dark Mode. Dark mode focused split panes also used stark near-white `--v3-accent` borders.
- **Root cause**:
  1. `TerminalSurface.tsx` only read `settingsStore.theme` + `matchMedia`, ignoring DOM `data-theme`.
  2. `TerminalSurface.tsx` registered OSC 52/66 but had no OSC 10/11 query responder or DEC Mode 2031 (`CSI ? 2031 h/l`, DSR `?996n` -> `CSI ? 997 ; 1/2 n`) color-scheme reporting.
  3. `shell.css` applied `--v3-accent` (`#E4E4E7`) directly to `.v3-pane.is-split.is-focused` in dark mode.
- **Fix**:
  - Observe `<html data-theme>` via `MutationObserver` and resolve effective appearance through `resolveEffectiveTerminalAppearance` in `apps/desktop/src/lib/terminalTheme.ts`.
  - Respond to OSC 10/11 (`?`) with XParseColor 16-bit RGB (`formatOscColorQueryResponse`) and support DEC Mode 2031 + DSR `?996n` (`formatMode2031ColorSchemeDsr`), pushing live notifications on theme toggle.
  - Refine dark-mode focused split pane border in `apps/desktop/src/styles/shell.css`.

## B-PERF-01: Clicking agents/tabs reloads & flashes ChatUI, Terminal, Subagent panel, and Runtime popover
- **Symptom**: Every click switching between agents or tabs caused a visible reload/flash in both Terminal and ChatUI, plus subagent/runtime panels wiping to empty before re-fetching.
- **Root causes**:
  1. `TerminalSurface.tsx:4532` unconditionally called `flushPtyResize(term, focusedRef.current)` (`forceReclaim = true`) even in the `sameBox` branch, clearing `lastResizeSigRef` and sending `SIGWINCH` to the PTY on every tab click!
  2. `AgentsView.tsx:697` subscribed to `s.devices[agent.deviceId]?.sources` (a fresh array reference on every device snapshot) and listed `hostSources` in the main `session.events` + `subscribeStream` `useEffect` deps, causing periodic stream teardowns & 200-event reloads.
  3. `AgentsView.tsx` replaced `eventsState` with new array instances on SWR revalidation / return catch-up even when events were structurally identical, forcing full `foldConvEvents` + `ChatTimeline` + scroll-anchor re-renders.
  4. `ShellSidebar.tsx` only warmed `sessionEventsCache` on mouse hover, `ShellWork.tsx` `SubagentAsidePanel` wiped `setEvents([])` on every click, `InstanceRuntimePopover.tsx` reset `liveRuntime`/`livePorts` whenever `agent.listeningPorts` refreshed, and `MobileAgentDetail.tsx` unmounted `AgentDetailPanel` when tapping `文件/实例/信息`.
- **Fix**:
  - Skip forced `flushPtyResize` on `sameBox` activation when `ptySizeRef` already matches `(term.cols, term.rows)`.
  - Stabilize `hostSources` via primitive `hostSourcesKey`, guard all `setEventsState` writes with O(N) `areConvEventListsEquivalent`, keep normal tabs DOM-warm, idle-prewarm top sidebar agents into `sessionEventsCache`, cache `SubagentAsidePanel` & `InstanceRuntimePopover` state, hydrate `MainStage` faster, and keep `MobileAgentDetail` `AgentDetailPanel` mounted in a hidden layer.
