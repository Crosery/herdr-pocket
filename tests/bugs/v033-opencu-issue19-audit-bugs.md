# v0.3.3 Permanent Regression Ledger — OpenCU (`v0.9.2`) Backend Audit Fixes (GitHub Issue #19)

## Scope

Cross-package permanent regression & security boundary tests protecting all backend `P0`, `P1`, and `P2` findings from Daily-AC's OpenCU `v0.9.2` audit (GitHub Issue #19):

- **B-330-I19-01 (`[P0-1]` macOS Production Dependencies & Discovery Shadowing)**:
  - `apps/hostd/src/computerUseRuntime.ts` installs `@z10/opencu` production dependencies (`npm install --omit=dev --ignore-scripts --no-audit --no-fund`) after extracting `.tgz`, verifies `node_modules/@modelcontextprotocol/sdk` + `node_modules/zod` in `inspectOpenCuRoot`, and prevents broken managed dirs from reporting `desktopReady: true` or shadowing healthy global installs.
- **B-330-I19-02 (`[P0-2]` Safe Error/Stop Code Extraction)**:
  - `apps/hostd/src/computerUseEngine.ts` `detectErrorCodeFromContent` only extracts error/stop codes from `_meta["opencu/stop"]`, `_meta["opencu/error"]`, or `isError === true` with line-start `^([A-Z][A-Z0-9_]+):`, eliminating false kill-switch latches or `agentHandoff` transitions from normal app content.
- **B-330-I19-03 (`[P0-3]` Zero-Replay Bridge Error Handling & Standalone Guard)**:
  - `apps/hostd/src/computerUsePlugin.ts` `runComputerUseAct` forbids silent fallback & replay on `TimeoutError`, `ECONNRESET`, mid-flight `fetch failed`, or live-PID bridges, only allowing fallback when explicitly refused (`ECONNREFUSED`/`ENOENT`) with a dead bridge PID; `computerUseCli.ts` fails/warns clearly on stateful standalone CLI invocations without `hostd`.
- **B-330-I19-04 (`[P1-1, P1-5, P1-6, P2-1]` Cross-Platform Doctor, Pinned SHA-256 Fail-Closed & Manifest Contract)**:
  - macOS `--doctor` parsed via `JSON.parse` (`accessibility`, `screenRecording`, `ownPermissions`, `screenLocked`).
  - Windows `OpenCU.AgentDesktop.exe` checked at `.build/win/agent-desktop/OpenCU.AgentDesktop.exe`, remediation fixed to non-elevated PowerShell, and `opencu.cmd doctor` JSON parsed (checking top-level `error` even on exit 0).
  - Linux checks `AT_SPI_BUS_ADDRESS`, rejects WSLg XWayland (`detectPortalSession` `isWslg`/`isXWayland`), and parses `opencu-engine --doctor` JSON (catching exit-0 top-level `error`).
  - `OPENCU_PINNED_SHA256["0.9.2"]` pinned for `darwin-arm64`, `win32-x64`, `linux-x64`, `android-jar`; official origins preferred for checksums; fail-closed on missing hash; cross-OS Android `.tgz` extraction skips `.build/OpenCU.app` symlinks.
  - `$OPENCU_HOME` & `$XDG_DATA_HOME` discovered; `opencu.json` `mcp.command` + `mcp.args` trusted without mangling flags/subcommands.
- **B-330-I19-05 (`[P1-2, P1-3, P1-4, P1-7, P2-2, P2-4]` Engine Lifecycle, Android, MCP Proxy, osCapture & Relay Viewer-Only Gate)**:
  - `agent_desktop start` parses JSON `displayID`/`displayId`/`agentDisplayID`; Android `tools/list` loops on `nextCursor` and clears cache on reconnect; Android physical `androidScreen` separated from scaled JPEG `_meta["opencu/screenshot"]`, `drag` dispatches `adb shell input swipe`, non-ASCII text avoids ASCII-only `input text`.
  - `closeChildCleanly` 35s EOF window; fatal `stderr` lines propagated on exit; `_meta["opencu/stop"]`, `_meta["opencu/actionOutcome"] === "unknown"`, `AGENT_DESKTOP_IDLE_STOPPED`, `agentHandoff` blocking, atomic lock acquisition (zero TOCTOU), `isStatusOnlyDesktop`, Linux `DISPLAY` injection, `consentPending`, macOS virtual-display cursor & `osCapture` `display:<cgDisplayID>` bounds.
  - Dynamic per-agent `OPENCU_AGENT_NAME`/`OPENCU_AGENT_COLOR`, awaited `OPENCU_EVENT_SOCK` `bind()` readiness.
  - `hrp cu install` rejects non-TTY/agent callers; canonical env agentKey + bridge target stop-latch anti-bypass; `hrp cu mcp` SSE out-of-band notifications, non-blocking control lane, and bridge EOF session close; CLI `--serial`/`--scope`/Android schema sanitization.
  - `apps/relay/src/server.ts` enforces fail-closed `caller?.device?.kind !== "viewer"` in `routeRpc` for `cu.install`, `cu.takeover`, `cu.resume`, and `cu.stop`.
