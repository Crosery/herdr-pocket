# v0.3.16 QA Batch #6: macOS Antigravity FD Session Binding & Voice-Paste Modifier HUD Stuck Fix (`B-316-B6-*`)

Executable permanent regression and 2,000-step adversarial fuzz suite covering both P0 issues reported by QA (`t454`) against `v0.3.16-beta.1`:

- `B-316-B6-FD-01..03` (**macOS + Linux Antigravity `presence/<uuid>.lock` FD Session Binding & Retry Rebind**, rooted in `20517588` / `4e45cc39` / `d71de6b5`, author `Crosery`):
  - Proves `extractSessionIdFromFdPath` and `parseLsofFdOutput` prioritize `~/.gemini/antigravity-cli/presence/<uuid>.lock` (priority 3) above `conversations/<uuid>.db(.db-wal|.db-shm)` (priority 1), refuse ambiguous multi-DB shared processes when no `presence.lock` is held, and reject `brain/`, `(deleted)`, path traversal, non-UUID locks, and cross-harness paths.
  - Proves `SessionHints.refreshDarwinFds()` coalesces concurrent macOS `lsof -nP -Fn -p <pids>` probes into a single-flight non-blocking batch, preserves cold synchronous `key()` with 0 `/proc` reads on `darwin`, keeps SWR hits warm across TTL refresh without flicker, and binds concurrent same-cwd bare Antigravity terminals (`t3qk` 21 minutes late + `t454` 71s apart) 100% accurately via Pass 0.
  - Proves `Host.sessionOf()` (e.g. clicking「重试关联」) forces an async macOS FD `lsof` + Uniflo refresh and resolves `sessionKey` immediately on the first call.
- `B-316-B6-HUD-01..02` & `B-316-B6-RUST-01` (**Three-Layer Voice-Paste Phantom/Stuck `⌘` Hold HUD Defense**, rooted in `2b45ee0f` / `e4b64100` / `2b83f88c` / `6ae293e4`, author `Crosery`):
  - Proves `createModifierHoldController` enforces a deterministic causal `chordConsumed` lock (zero magic time windows), removes the faulty `keyup("v", metaKey=true)` hold-timer re-arm branch, ignores key repeats while inactive, listens to `compositionend`, survives 2,000 adversarial voice-paste/shortcut/IME steps with 0 phantom HUD shows and 0 stuck HUDs, and preserves genuine physical `⌘` hold & sub-modifier narrowing.
  - Proves Rust `query_os_modifiers` queries `HID_SYSTEM_STATE` exclusively (rejecting synthetic session-only `COMBINED_SESSION_STATE` modifiers) and `voice/insert.rs` `paste_keystroke` uses `CGEventSourceStateID::Private` + `CGEventTapLocation::Session` + `CGEventFlagNull` on keyup.

Paired executable suite: [`tests/bugs/v0316-qa-batch6-sessionbind-voicehud-bugs.test.ts`](./v0316-qa-batch6-sessionbind-voicehud-bugs.test.ts).
