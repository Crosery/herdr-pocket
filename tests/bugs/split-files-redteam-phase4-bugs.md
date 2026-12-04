# Phase-4 Red-Team Bug Ledger: Split-Screen `FilesPanel`, `FileTreeLoadController` & `hostd` Refresh

Paired executable test suite: `tests/bugs/split-files-redteam-phase4-bugs.test.ts`

## B-RT4-01 — Cross-Device Hijack in `resolveFilesTarget`

- **Location**: `apps/desktop/src/shell/ShellWork.tsx` (`resolveFilesTarget`)
- **Failure**: When `selectedSpace` is `null` and the focused tab is an online optimistic agent on Device B (`dev-b`) with no confirmed same-cwd/same-space sibling on `dev-b`, `resolveFilesTarget` evaluates `findPreferredKey(withFolder, [...tabSiblingAgentKeys, lastAgentKey])` with **no `deviceId` filter** before considering `fromTab`. This hijacks `FilesPanel` onto Device A's `lastAgentKey` / sibling agent, exposing the wrong machine's files to view/edit/delete operations.
- **Invariant**: Never override an online `fromTab` with valid `cwd` on `desiredDevId` using an agent from a different `deviceId`.

## B-RT4-02 — Permanent `"loading"` Deadlock on Expanded Subdirs After `deactivate() -> activate()`

- **Location**: `apps/desktop/src/views/WorkbenchView.tsx` (`createFileTreeLoadController`)
- **Failure**: If an expanded subdirectory `"src"` is in-flight (`lists["src"] === "loading"`) when `deactivate()` runs (React 19 StrictMode double-effect or `<Activity>` hibernation), `deactivate()` bumps `workspaceGen += 1`, fencing the in-flight response. On `activate()`, only root `""` is checked for recovery. `"src"` remains stuck at `"loading"` permanently — even collapsing and re-expanding via `toggleDir("src")` checks `!lists[dirPath] || "error" in lists[dirPath]`, which is `false` for `"loading"`.
- **Invariant**: `activate()` must recover all open non-loaded paths (or clear stale `"loading"` slots invalidated by `deactivate()`), so no expanded directory can ever deadlock on `"loading"`.

## B-RT4-03 — `hostd` `refreshHcAgentsOnce` Single-Flight Stale-Snapshot Race on Back-to-Back Splits

- **Location**: `apps/hostd/src/host.ts` (`files.list`, `refreshHcAgentsOnce`)
- **Failure**: When Split #1 triggers `refreshHcAgentsOnce()` (`pass1`) whose `hc.list()` snapshot predates Split #2 (`t2`), a concurrent `files.list` for `t2` coalesces onto `pass1` and immediately throws `RpcFailure("not_found")` when `pass1` returns `[t1]`.
- **Invariant**: A caller that joined an already-in-flight refresh and still fails `resolve()` must execute one fresh `hc.list()` refresh before throwing `not_found`.

## B-RT4-04 — Filesystem `ENOENT` on Confirmed Agent Swallowed Within `freshSwitchGraceMs`

- **Location**: `apps/desktop/src/views/WorkbenchView.tsx` (`createFileTreeLoadController`)
- **Failure**: `isOptimisticOrSplitRace` matches ANY `not_found` within `freshSwitchGraceMs` (2000ms), even when the agent is confirmed, did not switch mid-flight, and the error message is a filesystem `ENOENT` rather than an agent-missing error. Refreshing a genuinely deleted subdir silently swallows the error and leaves stale deleted entries visible; expanding a deleted subdir stalls with bogus retries.
- **Invariant**: On a confirmed, unchanged agent, filesystem `not_found` (`ENOENT`) on a subdirectory (`path !== ""`) that does not match agent-missing text must surface the error immediately with 0 retries.
