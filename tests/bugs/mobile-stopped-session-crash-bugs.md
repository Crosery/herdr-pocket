# Bug Ledger — Mobile Stopped-Session Tap Crash (`B-MSCR-01`..`B-MSCR-06`)

Executable failing-first ledger:
- Repo-level suite: `tests/bugs/mobile-stopped-session-crash-bugs.test.ts`
- Package-local suite: `apps/mobile/test/mobile-stopped-session-crash.test.ts`

## Summary

Tapping an agent whose session has stopped / exited back to the shell (`exitedToShell: true`, `isShell: false`, `sessionKey: undefined`) — either from an assistant stopped-notice card (`AgentLink` -> `/agent/[key]`) or directly from the Agents tab — immediately crashed the mobile app in production builds.

## Root Causes

1. **B-MSCR-01 — Unconditional render-time `setSessionState` infinite loop on `shellExited`**:
   - In `apps/mobile/src/components/chat.tsx` (`SessionChatView`), `const shellExited = Boolean(!sub && exitedToShell && !agent.sessionKey)` depends solely on props and remains `true` on every render.
   - Because `if (... || shellExited || ...)` called `setSessionState({ agentKey: agent.key, propSession: agent.sessionKey, session, program })` unconditionally with a brand-new object reference on every render, React hit its synchronous re-render limit (`Too many re-renders`) and threw an uncaught render exception immediately upon opening any exited-to-shell agent.
2. **B-MSCR-02 — Live active-to-stopped transition must clear state once and converge**:
   - Transitioning an already-mounted active session (`sessionKey: "s1"`, `program: "pid:42"`) to stopped (`exitedToShell: true`, `sessionKey: undefined`, `program: "shell"`) must clear `session` / `propSession`, set `sessionEnded = true`, and reach a fixed point (`stateChanged === false && endedChanged === false`) on the immediately following render.
3. **B-MSCR-03 — Stale React Query cache resurrection ping-pong loop**:
   - Even when `useQuery({ enabled: active && hasSession })` disables fetching (`hasSession === false`), React Query v5 still returns cached `q.data` from prior views of the agent.
   - Reading raw `q.data?.sessionKey` into `sessionSwitchedByPage` resurrected the old session key into `sessionState`, which on the next render was wiped back to `undefined` by `shellExited`, creating a second infinite ping-pong loop and risking stale event flash on an exited session.
4. **B-MSCR-04 — Full transition-matrix & fuzz fixed-point convergence**:
   - All render-phase transitions (`pidDropped`, `droppedToEmpty`, `isOtherProgram`, agent switches, stopped-to-restarted recovery, subagent viewing while parent exited, and active `q.data` session rotation) must preserve intended behavior and converge to a strict fixed point across randomized transition sequences.
5. **B-MSCR-05 — Unprotected `decodeURIComponent` on route param `params.key`**:
   - `apps/mobile/src/app/agent/[key].tsx` called raw `decodeURIComponent(String(params.key))` during render, which throws `URIError` on malformed `%` sequences or array-shaped Expo Router params.
6. **B-MSCR-06 — Missing Expo Router `ErrorBoundary` in mobile routes**:
   - Neither `apps/mobile/src/app/agent/[key].tsx` nor `apps/mobile/src/app/_layout.tsx` exported an Expo Router `ErrorBoundary`, turning any unexpected render error into an immediate native process abort instead of a recoverable themed fallback screen.
