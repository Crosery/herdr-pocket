# Computer-Side Terminal Crash Prevention, External Crash Fallback & Mobile Terminal Input Rendering Bug Ledger

Executable failing-first L1+L2+L3 TDD specification covering all 16 verified defects (`B-MTCL-01`..`B-MTCL-16`) across `packages/protocol`, `apps/hostd`, `apps/relay`, `apps/desktop/src-tauri`, `apps/mobile`, `apps/desktop/src` (Desktop + H5/Harmony mobile shell), and `apps/harmony`.

## Reproduction Commands

Run standalone from repository root:

```sh
node --test apps/hostd/test/hcscreen-lifecycle.test.ts
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test apps/mobile/test/terminal-chat-lifecycle.test.ts
node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/terminal-chat-lifecycle.test.ts
node --test tests/bugs/mobile-terminal-chat-lifecycle-bugs.test.ts
node --test tests/contracts/terminal-chat-lifecycle-contract.test.ts
```

Or via repository verification guardrails:

```sh
pnpm verify:hygiene
node --test tests/guardrails/repo-hygiene.test.ts
node scripts/verify/test-guard.mjs
```

---

## Summary Ledger (`B-MTCL-01`..`B-MTCL-16`)

| Bug ID | Failure Mode | Severity | Target Files | Covered By | Mutation Target | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `B-MTCL-01` | A (Computer Crash) | Critical | `apps/hostd/src/hcscreen.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-01` | Verified Failing |
| `B-MTCL-02` | A (Computer Crash) | Critical | `apps/hostd/src/vt.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-02` | Verified Failing |
| `B-MTCL-03` | A (Computer Crash/Leak) | High | `apps/hostd/src/hcscreen.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-01`, `M-04` | Verified Failing |
| `B-MTCL-04` | A & C (Freeze/No Echo) | Critical | `apps/hostd/src/hcscreen.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-03`, `M-04` | Verified Failing |
| `B-MTCL-05` | A & B (External Crash) | Critical | `apps/hostd/src/host.ts` | `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-06` | Verified Failing |
| `B-MTCL-06` | A (Desktop Tauri Crash) | High | `apps/desktop/src-tauri/src/local_term.rs` | `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-14` | Verified Failing |
| `B-MTCL-07` | B (Stale ChatUI — Host) | Critical | `packages/protocol/src/index.ts`, `apps/hostd/src/hc.ts`, `apps/hostd/src/uniflo.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-07` | Verified Failing |
| `B-MTCL-08` | B (Stale ChatUI — RN) | Critical | `apps/mobile/src/components/chat.tsx`, `apps/mobile/src/app/agent/[key].tsx`, `apps/mobile/src/lib/chatQueue.ts` | `apps/mobile/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-09` | Verified Failing |
| `B-MTCL-09` | B (Stale ChatUI — H5/Desktop) | Critical | `apps/desktop/src/lib/chatFold.ts`, `apps/desktop/src/views/AgentsView.tsx` | `apps/desktop/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-10` | Verified Failing |
| `B-MTCL-10` | C (Silent Input Drop — Host) | Critical | `apps/hostd/src/hcscreen.ts`, `apps/hostd/src/hc.ts`, `apps/hostd/src/host.ts` | `hcscreen-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-05` | Verified Failing |
| `B-MTCL-11` | C (Input Loss/IME — RN) | High | `apps/mobile/src/components/detail.tsx`, `apps/mobile/src/lib/typing.ts`, `apps/mobile/src/lib/relay.ts` | `apps/mobile/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-11` | Verified Failing |
| `B-MTCL-12` | C (Invisible Echo — RN) | High | `apps/hostd/src/vt.ts`, `apps/mobile/src/lib/termscreen.ts`, `apps/mobile/src/components/detail.tsx` | `apps/mobile/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | `M-11` | Verified Failing |
| `B-MTCL-13` | C (Input/Echo Loss — H5/Harmony) | Critical | `apps/desktop/src/mobile/MobileTermPad.tsx`, `apps/desktop/src/components/TerminalSurface.tsx`, `apps/desktop/src/lib/terminalActivation.ts`, `apps/desktop/src/lib/terminalIme.ts` | `apps/desktop/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-12`, `M-13` | Verified Failing |
| `B-MTCL-14` | A & C (Reconnect Deadlock) | Critical | `apps/desktop/src/lib/relay.ts`, `apps/mobile/src/lib/relay.ts`, `apps/relay/src/server.ts` | `apps/desktop/test/terminal-chat-lifecycle.test.ts`, `apps/mobile/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts`, `terminal-chat-lifecycle-contract.test.ts` | `M-08`, `M-11`, `M-12` | Verified Failing |
| `B-MTCL-15` | D (Mobile/Harmony Stability) | High | `apps/desktop/src/lib/terminalWebglPool.ts`, `apps/harmony/entry/src/main/ets/pages/Index.ets` | `apps/desktop/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | — | Verified Failing |
| `B-MTCL-16` | D (Mobile UX & Recovery) | Medium | `apps/desktop/src/mobile/MobileAgentDetail.tsx`, `apps/mobile/src/components/detail.tsx` | `apps/desktop/test/terminal-chat-lifecycle.test.ts`, `apps/mobile/test/terminal-chat-lifecycle.test.ts`, `mobile-terminal-chat-lifecycle-bugs.test.ts` | — | Verified Failing |

---

## Pinned Shared Contracts

### 1. Crashed-to-Shell Protocol & Host Contract (`B-MTCL-07`, `B-MTCL-05`)

- `packages/protocol/src/index.ts`:
  - `Agent` adds optional `exitedToShell?: boolean` marking a terminal that previously ran a recorded agent app (`harness` preserved for tab placement) whose live foreground is now a bare shell with `t.status == null`.
  - `agentProgram(a: Pick<Agent, "isShell" | "programPid" | "exitedToShell">): string | null` returns `"shell"` when `a.isShell || a.exitedToShell`, `"pid:<n>"` when `programPid > 0`, and `null` otherwise (preserving older-host `agentProgram({ isShell: false }) === null`).
- `apps/hostd/src/hc.ts` (`HcAdapter.toAgent`) + `apps/hostd/src/uniflo.ts` (`UnifloAdapter.enrich`):
  - When `!t.status` and foreground is a bare shell while `meta?.app` restores `harness`, set `exitedToShell: true` while keeping `harness: restoredApp` and `isShell: false` (preserving `match.test.ts:211-247`).
  - `UnifloAdapter.enrich()` skips matching/re-attaching any session when `a.isShell || a.exitedToShell`.
- `apps/hostd/src/host.ts` (`publishNow()` & `terminal.kill`):
  - When an agent disappears, exits to shell, or changes `sessionKey`/`programPid`, immediately stop orphaned `terminal` and `session` streams, clean `streamStops`/`streamMeta`, and emit terminal stream closure notification (`stream_open` error / `stale`) to connected viewers.

### 2. Framed `hc connect` & VT Safety Contract (`B-MTCL-01`..`B-MTCL-04`, `B-MTCL-10`, `B-MTCL-06`)

- `HcScreens`:
  - Wraps hello banner `JSON.parse()` in `try/catch` and recovers via `lost()` + `child.kill()` with zero uncaught exceptions.
  - Rejects frame lengths `> 64 * 1024 * 1024` in `drain()` via `lost()`.
  - Bounds `early` buffers per unattached channel (`<= 8 MiB`, target `4 MiB`) while **never dropping `CLOSE`**.
  - Routes synchronous `stdin.write()` throws through `lost()` (killing child, rejecting pending `replies`, and closing active `streams`).
  - Replenishes `CREDIT` continuously in `watch()` across `> 32 MiB` bursts, applies `RESIZE` frames via `screen.resize(cols, rows)`, and **always calls `onError` on channel `CLOSE` in both `watch()` and `watchRaw()`**.
  - `send()` returns `boolean` (`false` when child/stdin is missing, destroyed, or unwritable); `input()` and `paste()` reject instead of succeeding silently so `terminal.input` RPC never returns fake `{ ok: true }`.
- `VtScreen` (`apps/hostd/src/vt.ts`):
  - Clamps `scrollUp`/`scrollDown` to `Math.min(n, this.bottom - this.top + 1)` so `CSI 9999999S/T` finishes in `< 50ms` without wiping scrollback.
  - Caps unterminated OSC/DCS/APC/PM/SOS `pending` buffer at `<= 65536` bytes so subsequent normal output still renders.
  - Tracks DECTCEM `?25h`/`?25l` cursor visibility and exposes cursor coordinates (`cursor` / `cursorX` / `cursorY` / `cursorVisible`) without altering default `toAnsi()`/`toText()` trimming.
- `apps/desktop/src-tauri/src/local_term.rs`:
  - Preserves `KIND_CLOSE` when `s.early` exceeds `MAX_EARLY_FRAMES` / `MAX_EARLY_BYTES`.
  - Handles `KIND_CLOSE` on `events_channel` (clears `events_channel` and recovers).
  - Marks `state.alive = false` (and tears down child) if `hc-framed-writer` exits on `stdin` write/flush error.

### 3. Client Zero-Stale-ChatUI, Reconnect & Input Rendering Contracts (`B-MTCL-08`, `B-MTCL-09`, `B-MTCL-11`..`B-MTCL-16`)

- `apps/desktop/src/lib/chatFold.ts` (`resolveSessionTrackTransition`):
  - Keeps `switched: false` for transient `undefined` when program is unchanged/unknown (preserving `chatSessionSwitch.test.ts`).
  - Returns `switched: true` and clears `nextOwner.sessionKey = null` on explicit `null` incoming sessionKey, on `"shell"` program transition (`exitedToShell`), OR when a previously known `"pid:*"` program loses both `programPid` (`program === null`) and `sessionKey` (`undefined`/`null`).
- `apps/desktop/src/views/AgentsView.tsx` & `apps/mobile/src/components/chat.tsx` & `apps/mobile/src/app/agent/[key].tsx`:
  - Clear `events`/`liveEvents`/`older`/`liveScreen`/`latestEventsByAgent`/`cachedFoldedRef`/`cachedSegmentsRef` on crash/exit/`not_found` and display explicit crash/ended recovery state.
  - Key RN `<MainDetail>`, `<ChatView>`, and `<TerminalView>` by `agent.key`.
- `apps/desktop/src/lib/terminalActivation.ts` (`createRelayFallbackController`):
  - On `state.kind === "error"`, allow fallback `readScreen()` recovery even after `sawRaw === true`.
- `apps/desktop/src/lib/terminalIme.ts` (`attachTerminalImeBridge`):
  - Rescue Android/Harmony `inputType === "insertCompositionText"` when `!composing && !inputEv.isComposing`, and diff `textarea.value` when `inputEv.data === null`.
- `apps/desktop/src/lib/relay.ts` & `apps/mobile/src/lib/relay.ts`:
  - Desktop `SocketClient` re-subscribes host streams on `device.online` and skips `history: 0` after offline/gap.
  - RN `SocketLink` notifies `streams.onState` on `ws.onclose` and `reconnectNow`.
- `apps/desktop/src/lib/terminalWebglPool.ts` & `apps/harmony/entry/src/main/ets/pages/Index.ets`:
  - Cap mobile/H5 WebGL pool `<= 2` while keeping desktop `MAX_WEBGL_POOL = 14`.
  - Add `.onRenderProcessExited` and `.onErrorReceive` recovery handlers in `Index.ets`.

---

## Protected-Test Compatibility Notes

All failing-first tests and planned Phase 2 fixes strictly preserve existing protected suites checked by `node scripts/verify/test-guard.mjs`:

1. `apps/hostd/test/match.test.ts:211-247`: `stopped.harness === "claude-code"` and `stopped.isShell === false` remain intact for stopped Herdr tabs; crashed-to-shell semantics are carried by `exitedToShell: true` + `agentProgram(stopped) === "shell"` + `UnifloAdapter.enrich()` skipping `exitedToShell`.
2. `apps/desktop/test/chatSessionSwitch.test.ts:30-59, 393-451`: transient `undefined` / `"   "` with unknown or unchanged `"pid:*"` program continues returning `switched: false`, and `agentProgram({ isShell: false })` continues returning `null`.
3. `apps/mobile/test/streamRetry.test.ts`: `planStreamRetry("not_found", ...)` continues returning `{ retry: false, reason: "terminal" }`.
4. `apps/hostd/test/vt.test.ts:5-19`: default `Screen.toText()` and `Screen.toAnsi()` keep clean trailing-blank trimming; cursor visibility is exposed via cursor metadata without injecting extra SGR into default `toAnsi()`.
5. `apps/desktop/test/terminalWebglPool.test.ts`: desktop `MAX_WEBGL_POOL` remains `14`; mobile `<= 2` cap applies under mobile/coarse-pointer viewports.
6. `apps/desktop/test/terminalActivation.test.ts` & `apps/desktop/test/terminalIme.test.ts`: normal `sawRaw === true` live sessions never poll `readScreen()` until an error occurs, and active IME composition (`composing === true && isComposing === true`) still suppresses premature preedit commits.
