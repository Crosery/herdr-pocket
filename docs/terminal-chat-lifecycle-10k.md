# 10,000-Step Terminal & Chat Crash Lifecycle Chaos Simulation & L4 E2E Specification

Executable suites:
- Layer 4 Multi-Process Wire Sequence Replay E2E: `tests/e2e/terminal-chat-crash-lifecycle.test.ts`
- Layer 5 10,000-Step Seeded Stateful Chaos Simulation: `tests/simulation/terminal-chat-lifecycle-10k.test.ts`

## Overview

This specification pairs a **4-flow real multi-process L4 wire-replay E2E suite** (real loopback `Relay` on `127.0.0.1:0` with `:memory:` SQLite + real `Host` + fake framed `hc connect` child process in `mkdtemp` + real client links) with a **10,000-step deterministic stateful chaos simulation** covering computer-side terminal crash prevention, external crash fallback (zero stale ChatUI retention), and mobile/H5 terminal input rendering (`B-MTCL-01`..`B-MTCL-16`).

- **Deterministic PRNG**: Mulberry32 seeded from `SIM_SEED` (default `20261202`), with zero unseeded randomness.
- **Reproducible Diagnostics**: Every simulation invariant assertion prints `seed=<n> step=<i> op=<OP>: <detail>`.
- **Self-Contained Runner Compatibility**: Both test suites register self-contained `node:module` `registerHooks` (resolving workspace packages and git-worktree `node_modules` automatically) and hard-guard `globalThis.fetch` to loopback `127.0.0.1` only so plain `node --test` executes offline in `< 8 seconds` total with zero external network or real-agent side effects.
- **Zero-Conflict Protected-Test Alignment**:
  - Preserves `apps/hostd/test/match.test.ts:211-247` (`B-MTCL-07`): stopped-agent tabs listed by desktop app metadata may retain `harness` & `isShell: false` while setting `exitedToShell: true`, reporting `agentProgram(agent) === "shell"`, and skipping dead `sessionKey` attachment in `UnifloAdapter.enrich()`.
  - Preserves `apps/desktop/test/chatSessionSwitch.test.ts` (transient `undefined` `sessionKey` for the same program keeps current session; crashing or exiting to bare `"shell"` clears stale ChatUI cleanly).
  - Preserves `apps/desktop/test/terminalActivation.test.ts` (startup `raw: true` bytes still cancel initial empty fallback timer; post-`sawRaw` stream `error` triggers recovery fallback).
  - Preserves `apps/desktop/test/terminalIme.test.ts` (active `isComposing: true` `insertCompositionText` stays suppressed mid-composition; non-composing `insertCompositionText` and `data: null` commits rescue cleanly).
  - Preserves `apps/mobile/test/streamRetry.test.ts` and `apps/hostd/test/hcscreen.test.ts`.

## Commands

```sh
# Run L4 multi-process wire sequence replay E2E suite
node --test tests/e2e/terminal-chat-crash-lifecycle.test.ts

# Run L5 10,000-step seeded stateful chaos simulation (default seed 20261202)
node --test tests/simulation/terminal-chat-lifecycle-10k.test.ts

# Reproduce L5 simulation with a custom seed
SIM_SEED=20261202 node --test tests/simulation/terminal-chat-lifecycle-10k.test.ts

# Verify repository hygiene & protected-test guardrails
pnpm verify:hygiene
node --test tests/guardrails/repo-hygiene.test.ts
node scripts/verify/test-guard.mjs
```

---

## Layer 4 Multi-Process Wire Sequence Replay E2E Matrix (Baseline RED on `6677f9f`)

| Test | Components Wired | Target Defects & Mutants | Baseline Status on `6677f9f` |
|---|---|---|---|
| `E2E-MTCL-1` | Loopback `Relay` + real `Host` (`HcAdapter.toAgent`, `UnifloAdapter.enrich`, `publishNow`, session stream) + `SimViewer` + `resolveSessionTrackTransition` | `B-MTCL-05`, `B-MTCL-07`, `B-MTCL-09` (`M-06`, `M-07`, `M-10`) | FAIL RED (`ERR_ASSERTION`) |
| `E2E-MTCL-2` | Loopback `Relay` + real `Host` + real `HcScreens` + fake framed `hc connect` child process + `SimViewer` | `B-MTCL-04`, `B-MTCL-10` (`M-04`, `M-05`) | FAIL RED (`ERR_ASSERTION`) |
| `E2E-MTCL-3` | Loopback `Relay` + real `Host` + real `HcScreens.watch()` + flow-controlled 34 MiB fake framed `hc` + `SimViewer` | `B-MTCL-04` (`M-03`) | FAIL RED (`ERR_ASSERTION`) |
| `E2E-MTCL-4` | Loopback `Relay` (`endStreams`, `sendVerdict`) + real `Host` + real Desktop/H5 `SocketClient` (`startRelayLink`, `subscribeStream`) + `createRelayFallbackController` | `B-MTCL-13`, `B-MTCL-14` (`M-08`, `M-12`) | FAIL RED (`ERR_ASSERTION`) |

### E2E Contracts
1. **`E2E-MTCL-1` (External `kill -9` Crash to Bare Shell -> Zero Stale ChatUI)**:
   - Live agent session streams turns over `Relay` -> computer PTY crashes externally back to bare `zsh` (`t.status = null`, `foreground = zsh`, while desktop `AppNames` still holds stale `meta.app = "claude-code"` and Uniflo retains historical session records).
   - Asserts: (a) `hostd` immediately publishes `agentProgram(crashedAgent) === "shell"` (`isShell: true` or `exitedToShell: true`, preserving `match.test.ts:211-247`) and `sessionKey: undefined`, (b) `hostd` terminates the orphaned `session` stream with explicit `stream_open(error)` / close event and removes it from `streamMeta`, (c) `resolveSessionTrackTransition` returns `switched: true` and `nextOwner.sessionKey === null` (both with prior `program` and on cold bare-shell hydration).
2. **`E2E-MTCL-2` (`hc` EOF / Dead Pipe -> Zero Fake `{ ok: true }` on `terminal.input` & Clean Recovery)**:
   - Live raw terminal stream opens through fake framed `hc` -> `hc` pipe breaks (`stdin.destroy()`) -> `terminal.input` RPC MUST reject with error (never fake `{ ok: true }` when 0 bytes reach PTY).
   - Fake `hc` sends `CLOSE` and exits abruptly -> client receives explicit stream error/closure notification (not silent freeze).
   - After `hc` recovers, fresh `stream_subscribe` + `terminal.input("echo RECOVERED_OK\r")` succeeds and echoes `RECOVERED_OK` back over the live stream.
3. **`E2E-MTCL-3` (PTY Burst > 32 MiB Credit Replenishment -> Post-Burst Input Echo Renders)**:
   - Flow-controlled fake framed `hc` streams 34 MiB (136 x 256 KiB) through real `HcScreens.watch()` (`rows: true` observer stream) and stalls emission whenever channel credit reaches 0.
   - Asserts `HcScreens.watch()` sends replenishment `CREDIT` frames beyond 32 MiB (`creditEntries >= 2`, `totalBytes > 33554432`) and subsequent `terminal.input("echo ALIVE\r")` renders `ALIVE` through the live stream.
4. **`E2E-MTCL-4` (Host Flap & Relay `stream_event` Drop -> Explicit `stream_open(offline)` + `seq` Gap Full Resync)**:
   - Host disconnects -> Relay `endStreams()` notifies real Desktop/H5 `SocketClient` with `stream_open(error: offline)`.
   - Host reconnects -> Relay broadcasts `device(online: true)` -> `SocketClient` automatically re-subscribes the host's terminal stream with `history > 0` (never `history: 0`).
   - Relay backpressure drop (`sendVerdict === "drop"`) creates a `terminal_data` `seq` gap -> post-`sawRaw` `createRelayFallbackController` recovers on stream error and client gap detector triggers full resync instead of rendering torn terminal state.

---

## Layer 5 10,000-Step Seeded Stateful Chaos Simulation Matrix (Baseline RED on `6677f9f`)

### Chaos Operation Set (13 Operations)
`PTY_BURST`, `BAD_CSI_SCROLL`, `UNTERMINATED_APC`, `RESIZE`, `TYPE_KEY`, `IME_COMMIT`, `KILL_9_EXTERNAL`, `HC_RESTART`, `HOST_FLAP`, `RELAY_DROP_EVENT`, `WEBRTC_DEGRADE`, `TAB_SWITCH`, `SESSION_ROTATE`.

### Six Iron Invariants (Enforced Every Step)
1. **Zero `VtScreen` hang/OOM/unbounded `pending`**: `CSI S`/`T` scroll counts clamp to viewport height (no event-loop hang or scrollback flood) and `VtScreen.pending.length <= 65536` with subsequent printable text still rendering cleanly (`B-MTCL-02`, `M-02`).
2. **Zero stale ChatUI retention**: after `KILL_9_EXTERNAL`, `SESSION_ROTATE`, or `TAB_SWITCH`, crashed bare shells report `agentProgram === "shell"` (`isShell: true` or `exitedToShell: true`) and `sessionKey: undefined`, `resolveSessionTrackTransition` signals `switched: true`, and zero events from dead/previous sessions remain displayed (`B-MTCL-07`, `B-MTCL-09`, `M-07`, `M-10`).
3. **Zero silent input loss**: `HcScreens.input()` rejects on dead/unwritable pipe (never fake `{ ok: true }`), UTF-8 chunking preserves multi-byte strings, and `attachTerminalImeBridge` rescues non-composing `insertCompositionText` and `data: null` mobile IME commits (`B-MTCL-10`, `B-MTCL-13`, `M-05`, `M-13`).
4. **Zero zombie `"live"` streams**: channel `CLOSE`/EOF triggers `onError` in both `HcScreens.watch()` and `watchRaw()`, host/hc outage forces stream state out of `"live"`, and post-`sawRaw` `createRelayFallbackController` runs recovery on error (`B-MTCL-04`, `B-MTCL-13`, `M-04`, `M-12`).
5. **Zero torn screen after `seq` gap / reconnect**: host flap re-subscribes automatically on `device(online: true)` with `history > 0` (`history: 0` forbidden after gap/offline), and live `applyRows` output matches ground-truth `VtScreen.ansiLines()` (`B-MTCL-13`, `B-MTCL-14`, `M-08`, `M-12`).
6. **Eventual convergence**: post-chaos recovery wave converges `VtScreen`, client rows, and ChatUI session ownership to exact ground-truth PTY and session state.

| Test Case | Scope | Steps / Cycles | Baseline Status on `6677f9f` |
|---|---|---:|---|
| `SIM-MTCL-10K` | Unified 13-op stateful chaos + all 6 invariants + convergence wave | 10,000 steps | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-1` | `VtScreen` scroll clamp + `pending <= 65536` | 500 ops | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-2` | `HcAdapter.toAgent` + `UnifloAdapter.enrich` + `resolveSessionTrackTransition` | 1,000 ops | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-3` | Real `HcScreens.input()` dead pipe + `attachTerminalImeBridge` | Live pipe + IME | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-4` | Real `HcScreens.watch()`/`watchRaw()` `CLOSE` + `createRelayFallbackController` | Live CLOSE + fallback | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-5` | Real loopback `Relay` + `Host` + `SocketClient` host flap auto-resubscribe | Full flap cycle | FAIL RED (`ERR_ASSERTION`) |
| `SIM-INV-6` | Post-chaos `VtScreen` + bare-shell ground-truth convergence | Recovery wave | FAIL RED (`ERR_ASSERTION`) |

---

## Recorded Baseline Red Failure Proofs on `6677f9f`

### L4 E2E (`node --test tests/e2e/terminal-chat-crash-lifecycle.test.ts` — 0 pass / 4 fail)
- `E2E-MTCL-1`: `AssertionError [ERR_ASSERTION]: E2E-MTCL-1(a) B-MTCL-07: crashed bare-shell terminal must report agentProgram="shell" (isShell=false, exitedToShell=undefined, harness=claude-code)`
- `E2E-MTCL-2`: `AssertionError [ERR_ASSERTION]: E2E-MTCL-2(b) B-MTCL-10: terminal.input MUST reject when hc pipe is dead, never fake { ok: true } (got {"type":"rpc_result","id":"inp-dead-pipe","result":{"ok":true}})`
- `E2E-MTCL-3`: `AssertionError [ERR_ASSERTION]: E2E-MTCL-3 B-MTCL-04: HcScreens.watch() must replenish CREDIT beyond 32 MiB (frames=1, totalBytes=33554432)`
- `E2E-MTCL-4`: `AssertionError [ERR_ASSERTION]: E2E-MTCL-4 B-MTCL-14 (M-12): desktop SocketClient must re-subscribe host terminal stream automatically when device(online: true) arrives`

### L5 10k Simulation (`node --test tests/simulation/terminal-chat-lifecycle-10k.test.ts` — 0 pass / 7 fail)
- `SIM-MTCL-10K`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=5 op=BAD_CSI_SCROLL: B-MTCL-02: CSI 98996S pushed 500 scrollback rows (> viewport rows=24)`
- `SIM-INV-1`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=BAD_CSI_SCROLL: CSI 60630S pushed 500 rows (> 24)`
- `SIM-INV-2`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=KILL_9_EXTERNAL: crashed terminal must report agentProgram="shell" (isShell=false, exitedToShell=undefined, harness=claude-code)`
- `SIM-INV-3`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=TYPE_KEY: B-MTCL-10: HcScreens.input() silently resolved on dead stdin pipe instead of rejecting`
- `SIM-INV-4`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=HC_RESTART: B-MTCL-04: HcScreens swallowed channel CLOSE without calling onError (watchErrors=0, rawErrors=0)`
- `SIM-INV-5`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=HOST_FLAP: B-MTCL-14: SocketClient did not re-subscribe stream when host returned online`
- `SIM-INV-6`: `AssertionError [ERR_ASSERTION]: seed=20261202 step=0 op=CONVERGE: Invariant 6: pending remained unbounded after chaos (70027)`
