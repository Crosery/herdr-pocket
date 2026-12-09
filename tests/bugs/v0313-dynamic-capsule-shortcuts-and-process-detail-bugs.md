# v0.3.13-beta.2 UI Polish, Hold-Command 100% Coverage & Pane-Centered Process Detail Modal

## Reported Issues

1. **Top runtime badges cluttered & out of sync with bottom bar**:
   - Pane headers rendered multiple separate colored pills (`[3] [0/5]`) or jammed all 4 runtime categories side-by-side (`[1 4 8/8 15]`) instead of a single dynamically morphing capsule.
   - Top header could display `0/5` while the bottom ChatUI tray showed `1/5` because `InstanceRuntimePopover` did not share reconciled client-stream `fallbackTodoList` state with `ChatRuntimePinBar`.
2. **Bottom `ChatRuntimePinBar` awkwardly framed and vertically clipped**:
   - `.rt-pin-wrap` used full-bleed top-bar styling (`border-bottom`, `border-radius: 0`, `margin: 0`) directly above the rounded `.composer-card`, and its expanded drawer stacked a nested summary card inside a `184px` scroll container, slicing the 4th todo row in half.
3. **Hold-Command (`⌘`) shortcut hints incomplete**:
   - `ModifierChordHud` sliced items to only `7` (`Mod`) or `6` (sub-chords) and filtered out `helpOnly` shortcuts (`1..8`, `9`, `S`, `+/-`), hiding more than half of all shortcuts.
   - Several visible controls were missing `<SpatialHint>` (`terminalSearch`, `newSpace`, `focusComposer`, `openUsageCard`, `interruptAgent`, collapsed `settings`) or had `hide-on-bare-mod` (`togglePaneMode`, `splitDown`, `zoomPane`, `closeWholeTab`, `openModelPicker`, `openThinkingPicker`).
4. **Process rows non-interactive with no detailed execution view**:
   - Clicking a running process in the runtime popover or bottom tray did nothing; users needed a pane-centered dismissible modal showing live command line, telemetry, child processes, and detailed execution output.

## Fixes & Permanent Guards

- Added `clientFallbackTodoStore`, `publishClientFallbackTodoList`, and `reconcileAgentTodoList` in `apps/desktop/src/lib/floatingDock.ts`.
- Replaced multi-pill / multi-segment header triggers in `apps/desktop/src/components/InstanceRuntimePopover.tsx` with a single-focus Dynamic Morphing Capsule (`buildDynamicCapsuleFacets`, `resolveNextDynamicFacetKind`, micro-dot pager, hairline todo progress bar, event-driven morph + hover-paused rotation).
- Redesigned `ChatRuntimePinBar` as an integrated rounded composer tray with flat compact rows and wired `onOpenInspector`.
- Added full-coverage floating `.v3-chord-sheet` in `apps/desktop/src/shell/ModifierChordHud.tsx` (`buildChordHudModel`) covering 100% of `SHORTCUTS` across all 4 modifier chords, and completed `<SpatialHint>` coverage across `ShellWork.tsx`, `ShellSidebar.tsx`, and `AgentsView.tsx`.
- Added read-only `agent.process.detail` RPC (`packages/protocol`, `apps/hostd/src/runtime.ts`, `apps/hostd/src/host.ts`, direct/coalesce/mock layers) with strict PID ownership verification and secret redaction, plus pane-centered `ProcessDetailModalHost` across Desktop, HarmonyOS/H5, and Mobile.
