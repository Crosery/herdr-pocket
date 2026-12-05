# Recorded Bugs: Workstream D — `/resume` Fast Page Resume, `rewind` Turn-Checkpoint Rollback, & Interactive Swarm/Subagent Composer (`v0.3.3`)

Executable reproduction suite: [`tests/bugs/v033-resume-rewind-swarm-bugs.test.ts`](./v033-resume-rewind-swarm-bugs.test.ts)
Hostd harness & Swarm subscreen chaos suite: [`apps/hostd/test/resumeAllHarnesses.test.ts`](../../apps/hostd/test/resumeAllHarnesses.test.ts)

Run commands:

```sh
node --test tests/bugs/v033-resume-rewind-swarm-bugs.test.ts
node --test apps/hostd/test/resumeAllHarnesses.test.ts
```

## Summary

| Bug ID | Severity | Location | Summary |
| --- | --- | --- | --- |
| `BUG-D-01` | P0 (`/resume`) | `apps/desktop/src/views/AgentsView.tsx`, `apps/mobile/src/components/detail.tsx`, `apps/hostd/src/sessionRestore.ts`, `apps/hostd/src/create.ts` | `/resume` fell through to PTY TUI picker; `RESUMABLE_HARNESSES` omitted 12+ harnesses incl. `dsh`; Uniflo `supported: false` broke `gemini`/`mimocode`/`dsh`; launcher alias mismatches broke `qodercli`/`cursor-agent`/`droid`/`dsh-tui`; live session resume showed dead-end toast instead of returning `existingAgent` to jump straight to page |
| `BUG-D-02` | P1 (`rewind`) | `packages/protocol/src/index.ts`, `apps/hostd/src/host.ts`, `apps/desktop/src/components/RewindModal.tsx`, `apps/mobile/src/components/detail.tsx` | Sending `/rewind` dumped literal `/rewind` into PTY on unsupported harnesses (`codex`, `antigravity`, `gemini`, `opencode`, `omp`, `pi`), lacked busy-turn guards, gave no conversation-vs-disk-files clarity, and never restored the selected turn back into the composer |
| `BUG-D-03` | P0 (Swarm / Subagent) | `apps/desktop/src/components/SubagentNav.tsx`, `apps/desktop/src/views/AgentsView.tsx`, `apps/desktop/src/shell/ShellWork.tsx`, `apps/mobile/src/app/agent/[key].tsx`, `apps/hostd/src/host.ts`, `apps/hostd/src/hc.ts` | Viewing any subagent or Antigravity Swarm worker unmounted the ChatUI composer (`SubagentReadOnlyBar` / Mobile read-only text); Antigravity nested `/swarm` worker detail panels were undetected or failed to unwind in `hc.ts`, silently dropping typed messages |

## Root Causes & Permanent Fixes

### `BUG-D-01` — `/resume` Fast Page Resume & 21+ Harness Matrix
- **Root Cause**: Clients forwarded `/resume` raw to PTY; `sessionRestore.ts` filtered against only 9 harnesses and never searched beyond 48h or returned `existingAgent` on live collisions; `create.ts:resumeArgv` failed alias mapping (`qodercli`, `cursor-agent`, `droid`, `dsh-tui`).
- **Fix**: Intercept `/resume [query]` client-side (`parseQuickResumeCommand`) on Desktop & Mobile to open pre-scoped session picker with `本目录/全部`, harness pills, keyboard `↑/↓/Enter/Esc`, live instant page jump, and subtle terminal fallback; sync `RESUMABLE_HARNESSES`/`TRACKABLE_HARNESSES` to all 22 harnesses incl. `dsh`, add Codex `-c tui.resume_cwd=current`, fall back to `buildFallbackResumeArgv` when Uniflo reports `supported: false`, return `existingAgent` on live collision, and preserve `classifySlashAction("/resume")` untouched.

### `BUG-D-02` — `rewind` Per-Harness Capability & Composer Restoration
- **Root Cause**: No capability matrix or `session.rewind` RPC existed, causing unsupported harnesses to receive broken raw `/rewind` keystrokes while busy turns or existing drafts had no protection.
- **Fix**: Add `RewindCapability` (`native_tui_rewind` / `native_tree_branch` / `context_reset_replay`), `session.rewind` RPC with strict idle guard + capability enforcement (sending `/new` or `/clear` cleanly on `context_reset_replay`, never raw `/rewind`), `RewindModal` / Mobile rewind sheet with honest conversation-vs-disk notice, and `restoreComposerDraftWithRewind()` preserving existing drafts.

### `BUG-D-03` — Interactive Swarm / Subagent Composer & Nested `/swarm` Dismissal
- **Root Cause**: Desktop main pane, Desktop right aside, and Mobile `SubDetail` rendered read-only footers with no composer; `hc.ts` only recognized top-level `Swarm board` and capped at 3 steps with 90ms settle wait.
- **Fix**: Add `subagent.send` RPC (verifying lineage via `sessionOf`, strictly sanitizing roster slugs `^[a-z0-9][a-z0-9_-]{0,23}$` while blocking `all`/`coordinator` spoofing, trying direct Uniflo `watchdog` delivery with coordinator relay fallback), replace read-only footers with interactive `SubagentComposerBar` across Desktop main, Desktop aside, and Mobile `SubDetail`, add inline `agent.subscreen` recovery banner, and harden `hc.ts` nested `/swarm` detection & 4-step dismissal while preserving Hard Vetoes.
