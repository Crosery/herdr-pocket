# Bug Ledger — Mobile Slash Command Sync, Extreme Edge Cases & Chat/Relay Performance (`MOB-SL-01`..`MOB-SL-04`, `CLI-P1-02/07/09/10/11/12/14`, `CLI-P2-01/04`, `M1`..`M2`)

Executable failing-first ledger:
- Repo-level suite: `tests/bugs/mobile-slash-perf-edge-bugs.test.ts`
- Package-local performance suite: `apps/mobile/test/perf-mobile-chat-and-relay.test.ts`

## Summary

Audit of `apps/mobile` revealed four coupled groups of defects:
1. **Slash Command SSOT Drift & ChatUI Sync Failures (`MOB-SL-01`..`MOB-SL-04`)**:
   - `apps/mobile/src/lib/slashCommands.ts` maintained a divergent hand-written catalog mapping 16 harnesses (`cursor`, `qoder`, `qwen`, `kimi`, `kiro`, `copilot`, `factory`, `cline`, `roo`, `minimax`, `mimocode`, `zcode`, `devin`, `craft`, `openclaw`, `kodu`) to `CLAUDE_COMMANDS`, omitting Gemini `/model`, OMP `/switch`/`/effort`/`/fresh`/`/memory`, Pi `/thinking`/`/new`, and `/reset`.
   - `/clear`, `/new`, `/reset`, and `/fresh` pushed optimistic user bubbles + `ReplyDots` instead of immediately clearing local session views and distinguishing clean clear (`"已开启新对话"`) from crash/exit (`sessionEnded`).
   - `outbox.ts` set `TTL.uncertain = Infinity` (leaving slash commands permanently stuck), missed `compact_notice` and folded `tools.notes` matching, failed to suppress `ReplyDots` when `expectsAssistantReply === false`, and appended `capturedCommands` strictly at the bottom without deduplicating against transcript `command_result` cards (causing Claude `/cost` and `/context` double cards).
   - `pushModelSwitch` merged distinct models within 60s, and `compact_notice` reused `ModelSwitchBanner` with a CPU icon instead of a dedicated compaction divider.
   - Steer paths bypassed `classifySlashAction`, allowing active turns to be steered by slash commands and dropping staged attachments when text began with `/`.
2. **High-Severity Mobile Edge-Case Bugs (`CLI-P1-02`, `CLI-P1-07`, `CLI-P1-09`, `CLI-P1-10`, `CLI-P1-11`, `CLI-P1-12`, `CLI-P1-14`)**:
   - `CLI-P1-02`: Optimistic sends false-matched earlier identical user turns within 60s or any `ts === 0` turn forever (`outbox.ts`, `ShellChatView`).
   - `CLI-P1-07`: `fetchOlder` prepended overlapping pages without deduplication, causing duplicate FlashList keys.
   - `CLI-P1-09`: Tapping any no-arg slash command (`/clear`, `/help`, `/status`) left the Mobile slash popup permanently stuck open; popup also hard-truncated at 12 items with no dismiss control.
   - `CLI-P1-10`: Calling `forget()` during upload/queue still delivered the cancelled prompt (stripped of pictures) to the live agent; editing a queued prompt enqueued the draft before popping `q.id`, duplicating drafts if auto-drain raced.
   - `CLI-P1-11`: `usePending` mutated `state.byAgent` in place during `onRehydrateStorage` (skipping subscribers), neither `usePending` nor `useMobileQueue` merged pre-hydration actions, `useMobileQueue` crashed on null/corrupt `byAgent`, and `useSettings` used raw `AsyncStorage`.
   - `CLI-P1-12`: `SocketLink.revoked()` did not set `closed = true` or detach `AppState`/timers/direct links (reconnecting on foreground resume); `close()` left `ws.onmessage` attached; `device_removed` leaked direct links; `new WebSocket(...)` was unguarded.
   - `CLI-P1-14`: Orphaned `tool_call` cards spun forever across turns; `latestEventsByAgent` grew unbounded.
3. **Medium-Severity Mobile Edge-Case Bugs (`CLI-P2-01`, `CLI-P2-04`)**:
   - `CLI-P2-01`: `DirectLink.open` double-bracketed IPv6 literals, left `new WebSocket(...)` unguarded inside the address loop (aborting valid remaining IPs), and omitted `typeof ev.data === "string"` check in `DirectLink` constructor `onmessage`.
   - `CLI-P2-04`: `jumpToStart` continued RPCs/timers after unmount; `anchorId` broke when a standalone `tool` folded into a `tools` group; `attach()` used stale `pictures` closure; terminal-mode send wiped chat photo drafts; `outbox.ts` leaked `keep` entries on `.slice(-20)` eviction, failed to re-match already-echoed non-user slash rows, and let `failed` sends suppress `awaiting`.
4. **Mobile Hot-Path Performance Regressions (`M1`, `M2`)**:
   - `M1`: `foldEvents` had an `O(N^2)` fallback scan bug (`!isQuestionToolName(row.call.name)` scanned the entire `rows` array on every normal `tool_result`), reallocated noisy regex/set per call, lacked 16ms SSE batching, lacked a `mergeEvents` tail fast path, and allocated a `Set` even when `older.length === 0`.
   - `M2`: Mobile `relay.ts` lacked `reconcileAgentList` structural sharing, `chat.tsx` passed raw `agent` into `subCtx` and `extraData={subCtx}` into `<FlashList>`, `nowTick` churned when `sendsAll` was empty, and row components lacked `memo()`.
