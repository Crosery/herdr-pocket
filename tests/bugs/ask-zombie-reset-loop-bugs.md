# Bug Ledger — Classic Ask Zombie Card & Bounce-Back to Question 1 (`B-ASK-01`..`B-ASK-06`)

Executable failing-first ledgers:
- Repo-level suite: `tests/bugs/ask-zombie-reset-loop-bugs.test.ts`
- Desktop package suite: `apps/desktop/test/ask-zombie-reset-loop.test.ts`
- Mobile package suite: `apps/mobile/test/mobile-ask-zombie-reset.test.ts`

## Summary

After answering a single-question or multi-question `ask_question` prompt in the interactive Ask card (e.g., clicking Q1 Option 1 -> advancing to Q2 -> clicking Q2 Option 1), the CLI accepted the answers and closed its terminal choice menu, yet the UI immediately bounced back to Question 1 (`问题 1 / 2`, `terminalMenuSynced: false`, missing terminal descriptions and write-in option) and remained permanently stuck as a zombie card. Repeated clicks sent stray `Enter` keystrokes into the running terminal until the user manually dismissed the card.

## Forensic Root Causes

1. **B-ASK-01 — Upstream FIFO `call_id` drift leaves `ask_question` open forever**:
   - When an upstream transcript adapter shifts `tool_result` `call_id`s by one slot after an earlier unreturned/reordered call, the `ask_question` answer event (`A1: ...\nA2: ...`) arrives tagged with an earlier `run_command`'s `call_id` and `name`.
   - `findOpenQuestionToolCallWithId` and `foldConvEvents` matched only exact `ev.call_id === open.callId`, leaving the `ask_question` tool call permanently open (`running: true`, inline card stuck spinning, status banner stuck on "等待你确认", and `openCall` never cleared).
2. **B-ASK-02 — Unconditional `openQuestions[0]` fallback resurrects Question 1 after submission**:
   - Once the user submitted the final question (or single-question prompt) and the CLI closed its live terminal choice menu (`choices = []`), `buildAskQuestionDeck` / `buildMobileAskState` still saw `openCall` + `agentStatus === "working"` and fell back to `fallbackQ = openQuestions[0]` (`currentQuestionIndex: 0`), jumping right back to `问题 1 / 2`.
3. **B-ASK-03 — Mid-transition repaint gap & missing lifecycle tracking**:
   - Neither Desktop (`AgentsView.tsx`) nor Mobile (`detail.tsx`) tracked whether a `callId` had already rendered a live synced terminal menu (`seenLiveMenuCallId`) or been submitted/cancelled (`submittedCallId`), allowing any empty poll frame to resurrect a stale clickable Question 1 fallback while still needing to preserve Claude Code's post-Q2 live `"Submit answers"` screen.
4. **B-ASK-04 — Non-empty working terminal screen disproves prompt**:
   - When `terminal.read` has already returned a live working screen (spinner with `(esc to cancel)`, tool activity, or bare composer prompt, and no interactive choice/approval chrome) while `agent.status === "working"` and `interaction?.kind !== "question"`, falling back to an unsynced `openQuestions[0]` card fabricates a zombie menu over a running agent.
5. **B-ASK-05 — Write-in results, Esc cancel, and structured Ask telemetry**:
   - Custom write-in `A1:` / `A2:` answers and `Esc` cancellation must also close/suppress zombie fallback cleanly, and Desktop must emit sanitized structured `ask.*` telemetry events (`callId`, `qIdx`, `totalQ`, `synced`, `submitted`, `keysCount`).
6. **B-ASK-06 — Inline badge vertical wrap & cramped long-option columns**:
   - `.chat-q-rec` lacked `white-space: nowrap; flex-shrink: 0;`, causing the two-character `"推荐"` tag to break vertically onto two lines next to long options.
   - `.ask-deck-options` forced narrow multi-column boxes even for long multi-clause options; long options should stack cleanly in full-width rows (`.ask-deck-options.is-stacked`).
