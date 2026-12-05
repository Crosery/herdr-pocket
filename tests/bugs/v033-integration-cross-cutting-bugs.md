# v0.3.3 Cross-Cutting Integration Bug Regression Ledger

- **B-330-INT-01 (`host.ts` + `protocol` + `relay` [Issue #19 P1-7 & P2-5])**:
  - `Host.ensureResidentComputerUseBridge()` must start the lightweight loopback HTTP bridge unconditionally (matching `aiBrowser`'s bridge) without gating on `isComputerUseEnabled()`, so enabling `plugins.computerUse` via CLI or viewer RPC works immediately without restarting `hostd`.
  - All human-privileged hostd CU RPCs (`cu.install`, `cu.setEnabled`, `cu.takeover`, `cu.resume`, `cu.stop`) must enforce fail-closed `caller?.kind !== "viewer"` (rejecting unknown `from` IDs and non-viewer devices), and `packages/protocol/src/index.ts` requires `actor: "user"` on all five RPCs.
- **B-330-INT-02 (`PluginsPane.tsx` [Issue #19 P1-8])**:
  - In the OpenCU detail modal, switching to a remote host must read `cuStatus?.enabled` and call `cu.setEnabled` on the remote host instead of mutating local `cfg.plugins.computerUse`.
  - Clicking「更新 OpenCU 运行时」when already installed must pass `force: true` to `cu.install`.
- **B-330-INT-03 (`ChatTimeline.tsx` + `AgentsView.tsx` [Workstream D])**:
  - `ChatTimelineRows` / `UserRowItem` must expose a per-user-message `回退到此处` (`onRewindToMessage`) hover trigger that disables cleanly while `isWorking` is true and is omitted for shell/subagent views.
