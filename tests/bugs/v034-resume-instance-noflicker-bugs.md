# Bug Ledger: v0.3.4 `/resume` Flicker Loop, Empty History & Current-Instance In-Place Resume

- **Bug ID**: `B-340-RESUME-01`
- **Reported**: Real user testing `v0.3.3` Desktop (`image-46.png`)
- **Symptoms**:
  1. `/resume` modal flickered continuously while open and reset user filters/search input on every background device update.
  2. Opening `/resume` inside a `codex` instance showed an empty dashed box (`当前筛选条件下没有匹配会话`) even when historical sessions existed in that directory.
  3. Modal showed a cluttered global host switcher instead of focusing on the active instance, and resuming spawned a duplicate tab instead of switching/replacing the idle current instance in-place.
- **Root Causes**:
  1. `SessionRecoveryModal` `useEffect` depended on `onlineHosts` (a freshly allocated array on every `liveStore.devices` WebSocket heartbeat), repeatedly resetting `hostFilter`, `cwdScope`, `harnessFilter`, `query`, focus, and re-running `refresh()`, while `{!loading && flatOrderedRows.length === 0}` toggled `.srec-empty` mount/unmount and jumped modal height every cycle.
  2. `sessionRestore.ts` enforced a 48h `UNIFLO_RECENT_WINDOW_MS` cutoff on empty-query `/resume`, omitted `is:root` (allowing subagents to flood Uniflo limits), and omitted `cwd:<path>` from Uniflo search queries.
  3. Frontend `normalizeCwdCompare` did not equate `~` paths (`~/work/...`) with host absolute paths (`/Users/.../work/...`), dropping every matched row, and did not merge `liveStore` live agents for older remote `hostd` hosts or auto-broaden empty strict results.
  4. `restore.resume` lacked `targetAddress` + `replaceTarget` in-place current-instance replacement semantics, and `shellStore` lacked `replaceAgentTabInPlace`.
- **Fix**:
  - `apps/hostd/src/sessionRestore.ts`: always include `is:root` + safe `cwd:` in `buildUnifloSearchQuery`; raise `/resume` history window to 90 days; add `targetAddress` + `replaceTarget` safe in-place bare-shell / post-spawn idle-instance replacement (never closing busy or failed-spawn instances); deep Uniflo lookup fallback beyond top 50.
  - `apps/desktop/src/lib/recoveryFilter.ts`, `SessionRecoveryModal.tsx`, `session-recovery.css`, `shellStore.ts`, `AgentsView.tsx`, `apps/mobile/src/components/detail.tsx`: primitive `onlineHostsSig` selector + one-shot open seed guard (0 flicker, 0 reset), stable `min-height: 280px` list with non-layout-shifting hairline progress bar, current-instance context bar & hidden host dropdown in `/resume`, tilde-aware CWD matching, client `liveStore` merge, smart zero-dead-end fallback, and `replaceAgentTabInPlace`.
- **Verification**: Real runtime behavioral tests (`tests/bugs/v034-resume-instance-noflicker-bugs.test.ts`) + real Playwright Chromium E2E flicker/heartbeat/in-place-resume test.
