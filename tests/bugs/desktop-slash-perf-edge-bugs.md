# Recorded Bugs: Desktop / H5 / HarmonyOS Slash Sync, Edge-Case Hardening & Hot-Path Perf

Executable reproduction suites:
- [`tests/bugs/desktop-slash-perf-edge-bugs.test.ts`](./desktop-slash-perf-edge-bugs.test.ts)
- [`apps/desktop/test/perf-chat-hotpaths.test.ts`](../../apps/desktop/test/perf-chat-hotpaths.test.ts)

Run commands:

```sh
node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-slash-perf-edge-bugs.test.ts
node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/perf-chat-hotpaths.test.ts
```

## Summary

| Bug ID | Audit Ref | Severity | Location | Summary |
| --- | --- | --- | --- | --- |
| `BUG-DSPE-01` | `RC-1..RC-8` | P0 (Slash Sync) | `apps/desktop/src/lib/slashCommands.ts`, `SlashCommandPopup.tsx`, `AgentsView.tsx`, `chatQueueLogic.ts`, `chatQueue.ts`, `chatFold.ts`, `ChatTimeline.tsx` | `/clear`, `/new`, `/reset`, `/compact`, `/status`, `/help`, `/cost`, `/context`, `/resume`, `/plan`, `/fast`, `/exit` stick on `等待会话同步…` + `○ 等待响应…`, auto-send destructively on popup `onMouseDown`/Enter, fail to clear timeline/queue/captured/btw state, duplicate `/cost`/`/context` cards, and bypass interceptors on steer/interrupt |
| `BUG-DSPE-02` | `CLI-P0-01` | P0 (State Corruption) | `apps/desktop/src/views/AgentsView.tsx:594-601, 901-922, 1057-1062` | Deterministic SWR cache poisoning on `S1 -> S2` session rotation writes `S1` closure events under `S2`'s SWR cache key |
| `BUG-DSPE-03` | `CLI-P0-02` | P0 (Boot Crash) | `apps/desktop/src/lib/store.ts:127-136, 228-283`, `ShellSidebar.tsx:80-87, 625`, `AgentsView.tsx:266-273, 4173` | `JSON.parse("null")` or non-array/wrong-type `localStorage` prefs throws uncaught `TypeError` at module boot or render |
| `BUG-DSPE-04` | `CLI-P0-03` | P0 (State Corruption) | `apps/desktop/src/lib/chatFold.ts:295-346`, `AgentsView.tsx:1737-1784` | `reconcileSessionEventsBatch` resurrects cleared sessions (`ownerKey === null`), reverts multi-hop rotations, and merges unkeyed cross-session batches; `loadOlderEvents` lacks `reqEpoch` guard |
| `BUG-DSPE-05` | `CLI-P0-04` | P0 (Data Loss / UX) | `AgentsView.tsx:3628-3715, 4984, 5107, 5183`, `GitPanel.tsx:310`, `AskQuestionDeck.tsx:181`, `usePaletteNav.ts:25`, `ModelSwitchDropdown.tsx:231, 594` | Missing CJK IME guards (`keyCode === 229`, `key === "Process"`, `gate.composing`, `IME_GUARD_MS`) allow IME Enter/Esc/Backspace to fire slash commands, submit answers, or checkout branches mid-composition |
| `BUG-DSPE-06` | `CLI-P1-01` | P1 (Stale Cache) | `apps/desktop/src/lib/sessionEventsCache.ts:34-40, 104-125, 194-245` | Cold-cache `invalidateCachedSession(agentKey)` fails to invalidate in-flight prefetches and epoch eviction resets to `0` |
| `BUG-DSPE-07` | `CLI-P1-02` | P1 (Lost Bubbles) | `apps/desktop/src/lib/chatQueueLogic.ts:72, 232-238, 308-312` | Optimistic sends false-match earlier identical user turns within 60s or any `ts === 0` turn forever, instantly erasing new bubbles and awaiting state |
| `BUG-DSPE-08` | `CLI-P1-03` | P1 (Wrong Ordering) | `apps/desktop/src/lib/chatQueueLogic.ts:351-386` | `interleaveOptimisticSends` places a newly sent bubble ABOVE the prior assistant reply when no trailing `turn_end` exists or `ts === 0` |
| `BUG-DSPE-09` | `CLI-P1-04` | P1 (Render Thrash) | `apps/desktop/src/shell/ShellWork.tsx:3595, 3608-3679` | `SubagentAsidePanel` effects depend on full `parentAgent` object, tearing down live stream and wiping events blank every 1–2s |
| `BUG-DSPE-10` | `CLI-P1-05` | P1 (Cross-Session Contamination) | `apps/desktop/src/lib/chatFold.ts:383-399`, `AgentsView.tsx:886-892, 940-947` | `createBufferedEventMerger` concatenates `prePageBuffer` on `replace: true` and lacks `reset()` to flush pending 16ms `liveBatch` on non-merger replace paths |
| `BUG-DSPE-11` | `CLI-P1-06`, `CLI-P1-07` | P1 (History Loss) | `apps/desktop/src/views/AgentsView.tsx:752-758, 1768-1769`, `chatFold.ts:103, 144` | Background hibernation slices `events` without updating `olderCursor`; `loadOlder` beyond 4000 events drops newly fetched pages via `.slice(-4000)` |
| `BUG-DSPE-12` | `CLI-P1-08`, `CLI-P1-10` | P1 (Leak / Race) | `apps/desktop/src/views/AgentsView.tsx:2635-2688, 3461-3469`, `chatQueue.ts:402-548, 607-613, 756-797, 977-993, 1016-1020` | `pickSlashCommand` leaks blob URLs & leaves uncontrolled textarea desynced; dismissed sends still transmit after upload; `injectedTerminalByAgent` never expires its 15s TTL; `drainAgentQueueIfReady` skips `pendingSwitchByAgent`; edit-queued duplicates draft |
| `BUG-DSPE-13` | `CLI-P1-12` | P1 (Socket Leak) | `apps/desktop/src/lib/relay.ts:607-616, 744-801` | Unauthorized token close leaks timers/listeners, `/v1/notify` loops every 5s on `4001`, and `openNotify` can leave duplicate orphan sockets |
| `BUG-DSPE-14` | `CLI-P1-13` | P1 (HarmonyOS) | `apps/harmony/entry/src/main/ets/{pages/Index.ets,bridge/PocketHarmonyBridge.ets}`, `module.json5`, `apps/desktop/src/App.tsx:283-310` | Cold-launch deep-link URL dropped before React mounts, `setSafeAreaListener` misses startup replay, `.onPermissionRequest` always requests mic instead of camera and lacks `.catch()` |
| `BUG-DSPE-15` | `CLI-P2-01`, `CLI-P2-02`, `CLI-P2-03`, `CLI-P2-05` | P2 (Edge Hardening) | `uploadLargeFile.ts`, `slashCommands.ts:1065`, `markdown.tsx:59-64, 344-358`, `shellStore.ts:581-594`, `workspacePersist.ts:149-156` | `xhr.timeout = 0` hangs P2P PUT + IPv6 `[[::1]]`; `matchSlashCommands` slices first char of non-`/` names; `RichMarkdown` breaks 4-backtick & info-string fences; incomplete tabs survive hydration; `workspacePersist` lacks per-section `try/catch` |
| `BUG-DSPE-16` | `Perf D1..D6` | P0/P1/P2 (Performance) | `AgentsView.tsx`, `ChatTimeline.tsx`, `chatFold.ts`, `chatImages.ts`, `markdown.tsx`, `syntaxHighlight.tsx`, `TerminalSurface.tsx` | Unstable timeline callbacks + unmemoized `RichMarkdown`/`TerminalSurface` + `nowTick` churn (`D1`); streaming `foldConvEventsIncremental` 0/60 cache reuse (`D2`); unfiltered per-line image regexes (`D3`); `mergeConvEvents` full Map+sort every 16ms (`D4`); quadratic CSS tokenizer (`D5`); unconditional 10k-cell Kitty scan + forward sync scan (`D6`) |
