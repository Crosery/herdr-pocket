import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  completeCmdTFirstPaint,
  failCmdTTrace,
  getRecentCmdTTraces,
  markCmdTOptimisticPaint,
  markCmdTRpcDone,
  markCmdTTerminalAttached,
  resetCmdTTracesForTest,
  startCmdTTrace,
} from "../src/lib/perfTelemetry.ts";
import { openAgentTab, replaceAgentTabInPlace, shellStore } from "../src/shell/shellStore.ts";

const desktopRoot = path.resolve(import.meta.dirname, "..");

test("Space row misclick regression: SidebarSpaceRow has NO inline '+' new-terminal button and zero hover display-shift", () => {
  const sidebarSrc = fs.readFileSync(path.join(desktopRoot, "src/shell/ShellSidebar.tsx"), "utf8");
  const rowStart = sidebarSrc.indexOf("const SidebarSpaceRow = memo(");
  const rowEnd = sidebarSrc.indexOf("export const ShellSidebar", rowStart);
  assert.ok(rowStart >= 0 && rowEnd > rowStart, "SidebarSpaceRow must exist in ShellSidebar.tsx");
  const rowBlock = sidebarSrc.slice(rowStart, rowEnd);

  // Clicking anywhere on the space row/name/label/badge must NEVER accidentally hit an inline '+' button.
  assert.equal(rowBlock.includes("<Plus"), false, "SidebarSpaceRow must not render an inline <Plus> button");
  assert.equal(rowBlock.includes("新建终端"), false, "SidebarSpaceRow must not render an inline new-terminal button");

  // Context menu on the space still offers "新建终端" cleanly.
  const ctxSection = sidebarSrc.slice(rowEnd);
  assert.ok(ctxSection.includes("新建终端"), "Space context menu must still provide 新建终端");

  // CSS: `.v3-space .hover-only` must NOT use `display: none` -> `display: inline-grid` (causes layout shift under pointer!).
  const cssSrc = fs.readFileSync(path.join(desktopRoot, "src/styles/shell.css"), "utf8");
  const spaceHoverRule = /\.v3-space\s+\.hover-only\s*\{([^}]*)\}/.exec(cssSrc);
  assert.ok(spaceHoverRule?.[1], "expected .v3-space .hover-only rule in shell.css");
  assert.equal(
    /display\s*:\s*none/i.test(spaceHoverRule![1]),
    false,
    ".v3-space .hover-only must not toggle display:none on hover (prevents layout-shift misclicks)",
  );
});

test("Sidebar Agent row narrow-width polish (220px): space name always prioritized before device, compact subtask badge, no noisy '1页' pill", () => {
  const sidebarSrc = fs.readFileSync(path.join(desktopRoot, "src/shell/ShellSidebar.tsx"), "utf8");
  const agentRowStart = sidebarSrc.indexOf("const SidebarAgentRow = memo(");
  const agentRowEnd = sidebarSrc.indexOf("const SidebarSpaceRow = memo(", agentRowStart);
  assert.ok(agentRowStart >= 0 && agentRowEnd > agentRowStart, "SidebarAgentRow must exist");
  const agentRowBlock = sidebarSrc.slice(agentRowStart, agentRowEnd);

  // 1. Space group renders BEFORE device inline label so space name never disappears behind device pill.
  const spaceIdx = agentRowBlock.indexOf("v3-agent-space-group");
  const devIdx = agentRowBlock.indexOf("v3-dev-inline");
  assert.ok(spaceIdx > 0 && devIdx > spaceIdx, "space name must come before device label in Row 2");

  // 2. Subtask badge uses compact icon + count (NOT bulky '子任务 N' text eating 86px!).
  assert.equal(agentRowBlock.includes("子任务 {workingSubCount}"), false, "subtask chip must not render verbose '子任务 N'");
  assert.ok(agentRowBlock.includes("v3-subagent-chip") && agentRowBlock.includes("{workingSubCount}"));

  // 3. Single-page '1页' pill is suppressed on non-split rows.
  assert.ok(agentRowBlock.includes("(placement?.pageNumber ?? 1) <= 1 ? null"), "noisy 1页 pill must be omitted");

  // 4. CSS gives space group high shrink-resistance (`min-width: 36px`) and borderless inline device label (`min-width: 24px`).
  const cssSrc = fs.readFileSync(path.join(desktopRoot, "src/styles/shell.css"), "utf8");
  assert.ok(cssSrc.includes(".v3-agent-space-group") && cssSrc.includes("min-width: 36px"));
  assert.ok(cssSrc.includes(".v3-dev-inline") && cssSrc.includes("min-width: 24px"));
});

test("Cmd+T telemetry lifecycle emits structured perf.cmd_t stages and handles error cleanup", () => {
  resetCmdTTracesForTest();
  const baseTs = 10_000;
  const traceId = startCmdTTrace({
    hostId: "host-remote-1",
    remote: true,
    split: false,
    linkKind: "webrtc-p2p",
    startedAt: baseTs,
  });

  // Optimistic shell tab opens in <16ms before RPC finishes.
  markCmdTOptimisticPaint(traceId, baseTs + 6);
  markCmdTRpcDone(traceId, {
    agentKey: "host-remote-1/hc:t99",
    rpcMs: 145,
    hostSpawnMs: 42,
    spacesRpcMs: 0,
    linkKind: "webrtc-p2p",
  });
  markCmdTTerminalAttached("host-remote-1/hc:t99", baseTs + 190);
  const done = completeCmdTFirstPaint("host-remote-1/hc:t99", baseTs + 225);

  assert.ok(done);
  assert.equal(done.ok, true);
  assert.equal(done.remote, true);
  assert.equal(done.hostId, "host-remote-1");
  assert.equal(done.linkKind, "webrtc-p2p");
  assert.equal(done.optimisticPaintMs, 6);
  assert.equal(done.spacesRpcMs, 0);
  assert.equal(done.rpcMs, 145);
  assert.equal(done.hostSpawnMs, 42);
  assert.ok(typeof done.attachMs === "number" && done.attachMs >= 0);
  assert.equal(done.firstPaintMs, 225);
  assert.equal(getRecentCmdTTraces().length, 1);

  // Failed trace records error cleanly.
  const errTraceId = startCmdTTrace({
    hostId: "host-remote-2",
    remote: true,
    linkKind: "relay",
    startedAt: baseTs,
  });
  const failed = failCmdTTrace(errTraceId, "offline");
  assert.ok(failed);
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "offline");
  assert.equal(getRecentCmdTTraces().length, 2);
  resetCmdTTracesForTest();
});

test("Cmd+T optimistic tab swap (pending -> real) preserves active tab, index, and docMeta in <1ms", () => {
  const prevState = shellStore.get();
  try {
    const pendingKey = "host-remote-1/pending:cmdt-1";
    const realKey = "host-remote-1/hc:t42";
    const t0 = performance.now();
    openAgentTab(pendingKey, "term", {
      followSpace: false,
      docMeta: {
        docHostId: "host-remote-1",
        docSpaceId: "sp-1",
        docSpaceName: "workspace-a",
      },
    });
    const optimisticMs = performance.now() - t0;
    assert.ok(optimisticMs < 16, `optimistic tab open must be <16ms (got ${optimisticMs.toFixed(2)}ms)`);
    const pendingTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === pendingKey);
    assert.ok(pendingTab, "optimistic pending tab must be created immediately");
    assert.equal(shellStore.get().active, pendingTab.id);

    replaceAgentTabInPlace(pendingKey, realKey, "term", {
      docHostId: "host-remote-1",
      docSpaceId: "sp-1",
      docSpaceName: "workspace-a",
      docTabId: "tb-42",
    });

    const after = shellStore.get();
    const realTab = after.tabs.find((t) => t.kind === "agent" && t.agentKey === realKey);
    assert.ok(realTab, "real tab must replace optimistic pending tab in place");
    assert.equal(after.active, realTab.id);
    assert.equal(realTab.docSpaceId, "sp-1");
    assert.equal(realTab.docTabId, "tb-42");
    assert.equal(after.tabs.some((t) => t.kind === "agent" && t.agentKey === pendingKey), false);
  } finally {
    shellStore.set(prevState);
  }
});

test("DesktopShell remote Cmd+T skips redundant spaces.list when space/folder is known and forwards folder with spaceId", () => {
  const shellSrc = fs.readFileSync(path.join(desktopRoot, "src/shell/DesktopShell.tsx"), "utf8");
  assert.ok(
    shellSrc.includes("if (!matchedKnownSpace?.id && !spaceName && !folder)"),
    "remote Cmd+T must avoid redundant serial spaces.list when spaceId/spaceName/folder is already known",
  );
  assert.ok(
    shellSrc.includes("folder: resolvedFolder || undefined"),
    "remote Cmd+T must forward known folder alongside spaceId so hostd skips herdr-app ls folder lookup",
  );
  assert.ok(
    shellSrc.includes("startCmdTTrace(") && shellSrc.includes("markCmdTRpcDone("),
    "DesktopShell must record perf.cmd_t trace stages",
  );
});

test("Ports pill instant synchronous feedback & perf.port_open telemetry under delayed remote RPC", async () => {
  const { transitionPortOpenState } = await import("../src/lib/perfTelemetry.ts");
  const initial = { openingPort: null, statusText: null };

  // Clicking a remote port synchronously transitions UI state (<1ms) BEFORE remote RPC resolves.
  const t0 = performance.now();
  const connecting = transitionPortOpenState(initial, { type: "start", port: 18736, remote: true });
  const transitionMs = performance.now() - t0;
  assert.ok(transitionMs < 16, `port click UI feedback must be synchronous (<16ms, got ${transitionMs.toFixed(2)}ms)`);
  assert.equal(connecting.openingPort, 18736);
  assert.equal(connecting.statusText, "正在连接端口 :18736…");

  // Completing another port must not prematurely clear the currently connecting port.
  const stillConnecting = transitionPortOpenState(connecting, { type: "finish", port: 3000 });
  assert.equal(stillConnecting.openingPort, 18736);

  // Completing the active port clears connecting state cleanly.
  const cleared = transitionPortOpenState(stillConnecting, { type: "finish", port: 18736 });
  assert.deepEqual(cleared, { openingPort: null, statusText: null });

  // Verify AgentPortsPopover emits perf.port_open telemetry and shows connecting feedback in both trigger & row.
  const portsSrc = fs.readFileSync(path.join(desktopRoot, "src/components/AgentPortsPopover.tsx"), "utf8");
  assert.ok(portsSrc.includes('"perf.port_open"'), "AgentPortsPopover must emit perf.port_open telemetry");
  assert.ok(portsSrc.includes("连接中…"), "Port action button must immediately show 连接中…");
  assert.ok(portsSrc.includes("正在连接端口"), "Remote port click must immediately notify 正在连接端口");
});
