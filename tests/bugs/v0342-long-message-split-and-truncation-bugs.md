# v0.3.42 Long Message Split & Antigravity Truncation / Skill Leakage Repro Ledger (Bug #7)

## Root Causes & Originating Commits

1. **Antigravity compact-transcript cross-boundary hydration failure (`apps/hostd/src/uniflo.ts`)**:
   - Originating commits: `ddddba28c` (Crosery, 2026-11-30), `7d6f62176` (Crosery, 2026-12-02), `86c7e4fff` (Crosery, 2026-12-14).
   - When an Antigravity `USER_INPUT` step contains `<USER_REQUEST>...</USER_REQUEST>` followed by `<ADDITIONAL_METADATA>` (`<SKILL>` or `<PLAN>`) and `<USER_SETTINGS_CHANGE>`, Antigravity's compact `transcript.jsonl` middle-truncates the full wrapped content, dropping `</USER_REQUEST>` and resuming inside `<SKILL>` / `<PLAN>`. Uniflo strips leading `<USER_REQUEST>\n` and trailing `<USER_SETTINGS_CHANGE>...</USER_SETTINGS_CHANGE>`, leaving `<truncated N bytes>` followed by raw skill prose + `</SKILL>\n</ADDITIONAL_METADATA>`.
   - `applyFullTextMatch` only matched `(startsWith(head) && endsWith(tail))` against `unwrapped` or raw `fullText`, failing on both candidates and leaving `<truncated N bytes>` + raw skill prose leaked into the user bubble.
   - `unwrapAntigravityUserRequest` also rejected trailing `<USER_SETTINGS_CHANGE>` directly after `</USER_REQUEST>` and could be misled if a trailing `<SKILL>` block literally mentioned `</USER_REQUEST>`.

2. **Optimistic-vs-persisted reconciliation split on truncated / expanded long messages (`apps/desktop/src/lib/chatQueueLogic.ts`, `apps/mobile/src/lib/mobileChatDedup.ts`)**:
   - Originating commits: `9be9bc03d` (Crosery, 2026-11-28, Desktop) & `e456f2687` (Crosery, 2026-12-06, Mobile).
   - When a long message (including `/swarm ...` or >64K messages) echoed back truncated or with leaked metadata, `approxSameLongText` (`minLen / maxLen >= 0.85` + tail equality) and `matchCoalescedOrEllipsizedSpan` (which skips `/`-prefixed prompts and only checked ellipsis on `send`) failed to reconcile, visually splitting one message into two bubbles.

3. **PTY paste bracketed-paste reset & monolithic huge-payload writes (`apps/hostd/src/hcscreen.ts`)**:
   - Originating commits: `4e45cc39b` (Crosery, 2026-11-22), `a6bd17298` (Crosery, 2026-11-22), `12e536c7d` (Crosery, 2026-11-23), `56ca2712e` (Crosery, 2026-11-24), `f6ccefb14` (Crosery, 2026-12-14).
   - `watchRaw` initialized `rawEntry.bracketedPaste = false` instead of seeding from `knownBracketedPaste`, clobbering `knownBracketedPaste` back to `false` on the first chunk lacking `?2004h`, causing subsequent multi-line `paste()` calls to emit raw `\n` bytes and split one message into multiple TUI submissions.
   - `openInputEntry` settled on the very first `DATA` frame without tolerating multi-frame or boundary-split `\x1b[?2004h`.
   - `paste()` wrote arbitrarily large payloads in a single monolithic `stdin.write` ignoring pipe backpressure (`drain`), with fixed `140ms` Enter wait and no per-terminal serialization.

4. **Legacy 20,000-char `terminal.send` cap & 64K `MESSAGE_TEXT_MAX` readback clip (`apps/hostd/src/host.ts`, `apps/hostd/src/uniflo.ts`)**:
   - Originating commits: `b3411f75` (Crosery, 2026-11-14, `host.ts:5576`) & `ddddba28c` (`uniflo.ts:577`).
   - `terminal.send` rejected >20,000-char messages with misleading `"text is required"` even though `terminal.input` allows 262,144 bytes, and `MESSAGE_TEXT_MAX` clipped 200KB messages at 64,000 chars.
