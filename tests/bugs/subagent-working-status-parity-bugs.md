# Parent Agent Subagent-Working Status Parity Bug Ledger (`B-SUB-01`..`B-SUB-05`)

Executable failing-first TDD regressions reproducing Bug Report C: a parent Agent displays as `已完成` / `空闲` across Hostd snapshots, Desktop Sidebar, Desktop AgentsView, H5/HarmonyOS `MobileAgentsTab`, and Expo Mobile (`iOS` / `Android`) while one or more of its Uniflo-tracked Subagents (including nested grandchildren) are still actively working.

Paired executable suites:

- [`tests/bugs/subagent-working-status-parity-bugs.test.ts`](./subagent-working-status-parity-bugs.test.ts) (`B-SUB-01`..`B-SUB-05`, 8 failing-first cases)
- [`apps/hostd/test/uniflo-subagent-rollup.test.ts`](../../apps/hostd/test/uniflo-subagent-rollup.test.ts) (`B-SUB-01a`..`B-SUB-01d`, 4 hostd failing-first cases against real `UnifloAdapter`)

Every test currently fails strictly on `AssertionError [ERR_ASSERTION]` on commit `5ee0203`.

## Reproduction Commands

Run standalone from the repository root (zero external loader required):

```sh
node --test tests/bugs/subagent-working-status-parity-bugs.test.ts
node --test apps/hostd/test/uniflo-subagent-rollup.test.ts
```

## Summary

| Bug ID | Area | Target Files | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `B-SUB-01` | Hostd Multi-Level Descendant Rollup & Live Child Activity | `apps/hostd/src/uniflo.ts` | `B-SUB-01` (`tests/bugs`), `B-SUB-01a`..`B-SUB-01d` (`apps/hostd/test`) | Verified Failing |
| `B-SUB-02` | Desktop Effective Group & Pure Subagent Helpers | `apps/desktop/src/shell/agentInfo.ts` | `B-SUB-02` | Verified Failing |
| `B-SUB-03` | Desktop Sidebar, AgentsView & H5 `MobileAgentsTab` Visual Parity | `apps/desktop/src/shell/ShellSidebar.tsx`, `apps/desktop/src/views/AgentsView.tsx`, `apps/desktop/src/mobile/MobileAgentsTab.tsx` | `B-SUB-03a`, `B-SUB-03b`, `B-SUB-03c` | Verified Failing |
| `B-SUB-04` | Expo Mobile Effective Status, Labels & Agent List Wiring | `apps/mobile/src/theme/tokens.ts`, `apps/mobile/src/app/(tabs)/agents.tsx`, `apps/mobile/src/components/agents.tsx` | `B-SUB-04a`, `B-SUB-04b` | Verified Failing |
| `B-SUB-05` | Cross-Platform Parity Contract (Hostd -> Desktop & Mobile) | `apps/hostd/src/uniflo.ts`, `apps/desktop/src/shell/agentInfo.ts`, `apps/mobile/src/theme/tokens.ts` | `B-SUB-05` | Verified Failing |

---

## Root-Cause Diagnosis

### `B-SUB-01`: Hostd `UnifloAdapter` Only Counts Direct Children and Misses Live Child Activity (`apps/hostd/src/uniflo.ts`)

1. **No multi-level descendant rollup (`uniflo.ts:1320-1352`)**:
   - `recordChildSession(s)` inserts `s` exclusively into `this.childByParent.get(s.parent)` and calls `this.recomputeParentCount(s.parent)`.
   - `recomputeParentCount(parentKey)` sums only direct entries of `this.childByParent.get(parentKey)`.
   - When root session `R` (`idle`) has child `C1` (`parent: R`, `idle`) and grandchild `G1` (`parent: C1`, `work`), `childCounts.get(C1)` becomes `[1, 1]` while `childCounts.get(R)` remains `[1, 0]`. `enrich()` (`uniflo.ts:1787, 1840-1841`) therefore publishes `subagents: 1, subagentsWorking: 0` for `R`, hiding the actively working grandchild.
   - Out-of-order ingestion (grandchild frame before direct child frame) also fails to roll up once the parent link connects.
   - Any multi-level traversal must remain cycle-safe (visited set / bounded depth, matching `rootSessionKey`).
2. **Live SSE child events do not propagate working state (`uniflo.ts:1290-1314`)**:
   - When Uniflo's `/v1/stream` emits a `tool_call`, `user_message`, or `assistant_message` event on a known child or grandchild session before flushing a `session` frame, `onLiveFrame()` does not mark that descendant as working or recompute ancestor `childCounts` and notify `onChange()` — especially when no `liveListeners` are subscribed to the child session key.
3. **Slow `is:sub` polling recovery interval (`uniflo.ts:1407`)**:
   - `refreshOnce()` hardcodes `now - this.lastSubRefreshAt >= 20_000` (20 seconds) even when subagents are actively working, delaying recovery if an SSE `session` frame is missed. While any subagent is working, `is:sub` refresh cadence must shorten to `<= 6000ms`.

### `B-SUB-02`: Desktop `listGroup()` Ignores `subagentsWorking` (`apps/desktop/src/shell/agentInfo.ts:16-19`)

- `listGroup(a, devices)` returns `a.status` directly for `"blocked" | "working" | "done"` and `"idle"` otherwise, ignoring `a.subagentsWorking`.
- Because `spaceSync.ts`, `sidebarTopology.ts`, `paletteAgents.ts`, `DesktopShell.tsx`, and `ShellWork.tsx` all derive status groups from `listGroup()`, an online `done`, `idle`, or `unknown` parent agent with `subagentsWorking > 0` gets bucketed as `"done"` or `"idle"` instead of `"working"`.
- Fix contract:
  - Export pure helpers `hasWorkingSubagents(a)` and `isOnlySubagentsWorking(a)`.
  - In `listGroup(a, devices)`: offline hosts still return `"offline"`; `"blocked"` always wins (`需要你`); otherwise online agents with `a.status === "working" || hasWorkingSubagents(a)` return `"working"`; when `subagentsWorking` is `0`/omitted, existing behavior is unchanged.

### `B-SUB-03`: Desktop Sidebar, AgentsView & H5 `MobileAgentsTab` Do Not Surface Active Subagent State

1. **`apps/desktop/src/shell/ShellSidebar.tsx:208-356`**:
   - `StatusMark` (`:208-213`) only labels `"working"` as `"运行中"` with no distinction when only subagents are working (`子 Agent 运行中`).
   - `SidebarAgentRow` (`:215-356`) does not inspect `agent.subagentsWorking` (via `hasWorkingSubagents` / `isOnlySubagentsWorking`) and renders no subagent-working chip/badge (must remain no-emoji).
2. **`apps/desktop/src/views/AgentsView.tsx:284-380, 3984-4032`**:
   - `counts` (`:3984-3988`), `sections` (`:3991-4008`), and `groupOf` (`:4028-4032`) bucket strictly by raw `a.status` without promoting online non-blocked agents with `(a.subagentsWorking ?? 0) > 0` to `"working"`.
   - `AgentRow` (`:356-375`) shows only total `agent.subagents` and raw `STATUS_LABEL[agent.status]` without showing active `subagentsWorking` count or the `"子 Agent 运行中"` state when the parent itself is `done`/`idle`.
3. **`apps/desktop/src/mobile/MobileAgentsTab.tsx:119-129, 201-222`**:
   - `counts` (`:119-123`) and `groupOf` (`:125-129`) ignore `subagentsWorking`, under-counting `"working"` and mis-grouping rows in both Space and Status views on H5/HarmonyOS.
   - Rows must surface a subagent-working badge reflecting `agent.subagentsWorking`.

### `B-SUB-04`: Expo Mobile Ignores `subagentsWorking` Across Tokens, Grouping, Filtering & Row Pills

1. **`apps/mobile/src/theme/tokens.ts:215-226`**:
   - Missing `effectiveAgentStatus(a: { status: AgentStatus; subagentsWorking?: number }): AgentStatus` returning `"blocked"` if `blocked`, `"working"` if `working` or `(a.subagentsWorking ?? 0) > 0`, else `a.status`.
   - `agentStatusLabel()` ignores `subagentsWorking`: online `done`/`idle`/`unknown` parents with `subagentsWorking > 0` display `"已完成"` / `"空闲"` / `"未知"` instead of `"子任务中"` (matching `/子.*运行中|子任务中/`).
2. **`apps/mobile/src/app/(tabs)/agents.tsx:248-313`**:
   - `counts` (`:248-252`), `shown` filter (`:258-261`), `sections` status grouping (`:263-275`), and `spaceGroups` counts + `RANK` sort (`:295-297`) all read raw `a.status` instead of `effectiveAgentStatus(a)`.
3. **`apps/mobile/src/components/agents.tsx:137-159`**:
   - `<StatusPill status={agent.status} ... />` (`:156`) uses raw `agent.status` instead of `effectiveAgentStatus(agent)`, rendering purple/gray pill colors instead of active working styling.
   - The subagent chip `<Text>` (`:144`) renders only total `子 agent {agent.subagents}` without displaying active `agent.subagentsWorking`.

### `B-SUB-05`: Cross-Platform Parity Contract

- Given the same online agent snapshot `{ status: "done", subagents: 3, subagentsWorking: 1 }` (or live `UnifloAdapter.enrich()` output with a working grandchild), Desktop `listGroup()` and Mobile `effectiveAgentStatus()` must both resolve to `"working"`, and both must return to `"done"` as soon as `subagentsWorking` drops to `0`.

---

## Sibling Audit Notes

Implementers fixing `B-SUB-03` and `B-SUB-04` should also audit these sibling detail headers for consistent display:

- `apps/mobile/src/app/agent/[key].tsx:177`: `<StatusPill status={agent.status} label={agentStatusLabel(agent)} compact />` (should also pass `effectiveAgentStatus(agent)`).
- `apps/desktop/src/mobile/MobileAgentDetail.tsx:143-145`: `<PocketBadge tone={online ? statusTone(agent.status) : "neutral"} ...>{online ? STATUS_LABEL[agent.status] : "离线"}</PocketBadge>` (should reflect active subagents when parent is `done`/`idle`).

---

## Existing Protected-Test Compatibility Notes

All fixes must preserve existing protected tests without modifying them:

1. `apps/desktop/test/safety-stores-state.test.ts:367-368`:
   - `listGroup(blockedAgent, devices) === "blocked"`
   - Offline device always resolves to `"offline"`
2. `apps/mobile/test/safety-extensions-store-tokens.test.ts:593-594`:
   - `agentStatusLabel({ status: st }) === statusLabel[st]` when `subagentsWorking` is omitted or `0`
   - `agentStatusLabel({ status: st, errored: true }) === "出错了"`
3. `apps/hostd/test/unifloLive.test.ts:179-200`:
   - Known-session live SSE events must update state in-place without triggering extra `/v1/sessions` refetches.
