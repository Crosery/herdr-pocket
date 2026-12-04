# ChatUI Bottom Blank Void & Cmd+T Terminal Flash Bug Ledger

Permanent read-only regression ledger for desktop ChatUI bottom blank-void layout bugs and `Cmd+T` new terminal tab flash bugs.

## B-CVF-01: ChatUI bottom blank void from `content-visibility: auto` on visible viewport tail
- **Symptom**: On active or idle long conversations in Desktop ChatUI (macOS WKWebView), 200–400px of blank empty space appears below the last message above the composer while `atBottom` is true.
- **Root cause**: `apps/desktop/src/styles/chat-tools.css` applied `content-visibility: auto; contain-intrinsic-size: auto 72px;` to every `.t3-chat-column` row, including newly streamed rows and the visible bottom tail. Collapsed `.t3-inline-thought` (24px) and `.act-group` (28px) rows were estimated at `72px` when `useLayoutEffect` set `el.scrollTop = el.scrollHeight`, then shrank asynchronously in WebKit without re-pinning, accumulating 44–48px of phantom void per row.
- **Fix**: Exclude the active bottom tail (`:not(:nth-last-child(-n+24))`) from `content-visibility: auto` so the live viewport and newly streamed rows always render with exact intrinsic geometry, keep `content-visibility: auto` on off-screen historical rows (preserving `<16ms` switch performance and `B-SW-01/02`), and set realistic `contain-intrinsic-size: auto 28px` on collapsed thought/activity rows.

## B-CVF-02: Missing `.t3-chat-column` `ResizeObserver` re-pin & initial-mount `autoFill` skip
- **Symptom**: Async height changes (image loads, `<details>` folds, font/layout settle) or page-1 folds shorter than one viewport left blank space without re-pinning or auto-filling older history.
- **Fix**: Observe `.t3-chat-column` with a `ResizeObserver` in `AgentsView.tsx` to re-pin `scrollTop` while `stickRef.current` is active (respecting `prependAnchorRef` and text selection), and stop early-returning after `initialPositionedRef.current = true` before the `autoFill` check.

## B-CVF-03: `Cmd+T` optimistic shell wiped by stale in-flight `agents` / `snapshot` frames
- **Symptom**: Pressing `Cmd+T` opens the new terminal tab immediately, then briefly flashes `"这个 Agent 已经结束，或者它的电脑离线了。"` before flashing back into the terminal.
- **Root cause**: `DesktopShell.tsx` added the new shell optimistically to `liveStore.agents[hostId]`, but any in-flight `hostd` `agents` or `snapshot` frame captured before `hostd` saw the new terminal called `reconcileAgentList` and deleted the optimistic shell, unmounting `AgentDetailPanel` and `TerminalSurface`.
- **Fix**: Introduce `apps/desktop/src/lib/optimisticAgents.ts` (`registerOptimisticAgent`, `clearOptimisticAgent`, `mergeOptimisticAgents`) with bounded 8s grace TTL, cleared automatically upon authoritative arrival or explicit `killLiveAgent`, and wire it into `relay.ts` (`applyHostAgents` and `case "snapshot"`), `DesktopShell.tsx`, and `ShellWork.tsx`.

## B-CVF-04: `Cmd+T` standalone tab yanked away by in-flight `herdr.doc` pull or CAS conflict
- **Symptom**: Pressing `Cmd+T` can momentarily flash back to the previous tab when `herdrDocSync` pulls an older doc or hits a CAS conflict before the new tab is persisted.
- **Root cause**: `herdrDocSync.ts` protected pending splits (`pendingSplits`) across CAS conflicts, but had no symmetric protection for newly created standalone `Cmd+T` tabs.
- **Fix**: Add `registerPendingTabPlacement` / `clearPendingTabPlacements` in `apps/desktop/src/shell/herdrDocSync.ts`, preserve the pending tab in `applyInboundDoc` with `mode: "term"` and `slot.dirty = true` for automatic CAS retry, and register it from `DesktopShell.tsx` on `Cmd+T` and `Cmd+N`.

## B-CVF-05: `TerminalSurface` first-frame unready flash, DOM->WebGL renderer swap flash, and 16ms premature empty reveal
- **Symptom**: Opening a new local terminal via `Cmd+T` visibly flashes before settling on the interactive prompt.
- **Root cause**: `<div ref={hostRef} className="tp-term-host" />` lacked initial `data-ready="false"` in JSX; `attachWebgl()` was deferred to `requestAnimationFrame` AFTER warm-pool `markHostReady("local")` already revealed the DOM renderer; and an empty initial buffer (cold spawn or standby `cd && clear` in flight) revealed after only `16ms`.
- **Fix**: Render `data-ready="false"` directly in initial JSX, attach WebGL synchronously when mounted active before first reveal, and use an `80ms` empty-buffer fallback (while still revealing immediately when initial prompt bytes flush).
