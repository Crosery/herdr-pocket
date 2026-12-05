# Bug Ledger: v0.3.5 Universal `/rewind` Multi-Harness Adaptation & 3,000+ Scenario Matrix

| ID | Severity | Files | Summary |
|---|---|---|---|
| `B-350-REWIND-01` | P0 (`protocol`) | `packages/protocol/src/index.ts` | `getRewindCapabilityInfo` omitted native `/rewind` on `crosery`/`prime`/`commandcode`/`reasonix`/`codebuddy`/`workbuddy`, lacked explicit `native_tree` (`/tree` for `omp`/`pi`/`claude`/`dsh`), `native_undo` (`/undo [N]` for `hermes`/`opencode`/`kilo`/`crush`/`grok`/`aider`), `native_restore` (`/restore` on `gemini`, `/rollback` on `hermes`), and used broken `/clear` instead of `/newtask` on `cline`/`roo` and `/new` on `amp`/`hermes` |
| `B-350-REWIND-02` | P0 (`hostd`) | `apps/hostd/src/host.ts` | `"session.rewind"` only dispatched hardcoded `/rewind` or reset, rejecting `/tree`, `/undo [N]`, `/restore`, and `/rollback`, and lacked strict integer bounds validation on `undoSteps` |
| `B-350-REWIND-03` | P1 (`desktop`/`mobile`) | `apps/desktop/src/components/RewindModal.tsx`, `apps/desktop/src/views/AgentsView.tsx`, `apps/mobile/src/components/detail.tsx` | Typing `/rewind <args>` (`2`, `#3`, `last`, `<keyword>`) leaked raw `/rewind <args>` directly to unsupported PTYs; `RewindModal` reset user selection on every background poll refresh; conversations >20 turns were silently truncated with no search; control-only slash rows (`/clear`, `/rewind`) polluted rewind turn lists; no option existed to carry a bounded summary of prior turns across `/clear` or `/new` |

## Verification

- `tests/bugs/v035-rewind-universal-harness-matrix-bugs.test.ts` runs **3,100+ deterministic behavioral, RPC, and chaos/fuzz scenarios** across all `HARNESS_REGISTRY` harnesses, aliases, binary paths, all 5 `RewindMode`s, live `Host` `"session.rewind"` RPC serialization/guardrails, `extractRewindTurns`/`resolveRewindTurnTarget`/`buildRewindReplayPrompt`/`restoreComposerDraftWithRewind`, and `detectSessionPageRewind`.
