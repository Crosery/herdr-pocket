# v0.3.13 Bug Ledger — GitHub Issue #38 Linux WebKitGTK + fcitx5 Terminal IME Character Replay

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-313-IME-01` | P0 (`desktop`) | `apps/desktop/src/lib/terminalIme.ts`, `apps/desktop/src/components/TerminalSurface.tsx` | `7b9c499` / `9a3a6d3` (`Crosery`) | `patchXtermCompositionHelper` still delegated `_finalizeComposition` to xterm's unpatched `substring(pos.start)` (replaying stale textarea history whenever WebKitGTK + fcitx5 drifted caret/offsets), `resetBuffer()` neither guarded `compHelper._isComposing`/`_isSendingComposition` nor reset `_dataAlreadySent`/`_compositionPosition`, back-to-back overlapping `compositionstart` clobbered `syncedValue` during `_isSendingComposition`, short coalesced CJK commits lacked suffix matching on `comp`, and Kitty/macOS custom `sendInput` branches bypassed synchronous `_finalizeComposition(false)`. | Fixed in `v0.3.13` |
