import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import type { Agent, Device, HerdrDoc, SpaceInfo } from "@herdr-pocket/protocol";
import {
  beginPendingSpawn,
  clearOptimisticAgent,
  clearOptimisticAgentsForTest,
  completePendingSpawn,
  failPendingSpawn,
  getOptimisticAgentPhase,
  isAgentStartingOrSyncing,
  isLocalTerminalAttached,
  isPendingSpawnAgentKey,
  markLocalTerminalAttached,
  markLocalTerminalClosed,
  markLocalTerminalDetached,
  mergeOptimisticAgents,
  registerOptimisticAgent,
} from "../src/lib/optimisticAgents.ts";
import {
  MAX_RAPID_INFLIGHT_SPAWNS,
  TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS,
  computeTerminalSpawnStreamRetryDelayMs,
  isPendingAgentKeyFormat,
  resolveMissingAgentPresentation,
  shouldScheduleTerminalSpawnStreamRetry,
} from "../src/lib/spawnLifecycle.ts";
import {
  clearPendingSplitPlacements,
  clearPendingTabPlacements,
  createHerdrDocSyncController,
  getPendingTabAgentKeys,
  registerPendingTabPlacement,
  type HerdrDocTransport,
} from "../src/shell/herdrDocSync.ts";
import {
  closeTab,
  openAgentTab,
  replaceAgentTabInPlace,
  shellStore,
  tabLeaves,
} from "../src/shell/shellStore.ts";
import { dismissScopedToasts, subscribeScopedToastDismiss } from "../src/lib/overlayStore.ts";
import { createAutoChatSwitchController } from "../src/lib/autoChatSwitchController.ts";

function mkAgent(hostId: string, localId: string, overrides?: Partial<Agent>): Agent {
  const key = localId.startsWith("pending:") ? `${hostId}/${localId}` : `${hostId}/hc:${localId}`;
  return {
    key,
    deviceId: hostId,
    source: "hc",
    localId,
    harness: "zsh",
    title: "终端",
    where: "demo",
    cwd: "/workspace/demo",
    status: "idle",
    isShell: true,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function resetAll(): void {
  clearOptimisticAgentsForTest();
  clearPendingTabPlacements();
  clearPendingSplitPlacements();
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    palette: false,
    peek: null,
  });
}

afterEach(() => {
  resetAll();
});

test("in-flight pending spawn never expires during slow agent.create (>8s) and transitions atomically without ghost resurrection", () => {
  const hostId = "host-slow";
  const t0 = 1_700_000_000_000;
  const existing = mkAgent(hostId, "t-old", { isShell: false, harness: "claude", title: "Existing" });
  const pendingKey = `${hostId}/pending:trace-1`;
  const pendingAgent = mkAgent(hostId, "pending:trace-1", { key: pendingKey });

  beginPendingSpawn(pendingAgent, t0);
  assert.equal(getOptimisticAgentPhase(pendingKey, t0), "spawning");
  assert.equal(isPendingSpawnAgentKey(pendingKey), true);
  assert.equal(isAgentStartingOrSyncing(pendingKey, t0 + 25_000), true);

  // Even 25s into a slow remote `agent.create`, stale snapshots MUST keep the pending shell alive.
  const at25s = mergeOptimisticAgents(hostId, [existing], t0 + 25_000);
  assert.equal(at25s.some((a) => a.key === pendingKey), true);
  assert.equal(
    resolveMissingAgentPresentation({ agentKey: pendingKey, now: t0 + 25_000 }).kind,
    "spawning",
  );

  // Complete spawn: pendingKey vanishes immediately (never resurrects as a ghost!) and realAgent enters awaiting_sync.
  const realAgent = mkAgent(hostId, "t-new-1");
  completePendingSpawn(pendingKey, realAgent, t0 + 25_500);
  assert.equal(isPendingSpawnAgentKey(pendingKey), false);
  assert.equal(getOptimisticAgentPhase(realAgent.key, t0 + 25_500), "awaiting_sync");

  const afterSwapStale = mergeOptimisticAgents(hostId, [existing], t0 + 26_000);
  assert.equal(afterSwapStale.some((a) => a.key === pendingKey), false, "pending placeholder must never resurrect");
  assert.equal(afterSwapStale.some((a) => a.key === realAgent.key), true, "newly created agent must survive stale frames");

  // Authoritative snapshot containing realAgent reconciles and clears the optimistic entry.
  const authoritative = mkAgent(hostId, "t-new-1", { title: "zsh · demo" });
  const afterAuth = mergeOptimisticAgents(hostId, [existing, authoritative], t0 + 26_500);
  assert.equal(afterAuth.find((a) => a.key === realAgent.key)?.title, "zsh · demo");
  assert.equal(getOptimisticAgentPhase(realAgent.key, t0 + 26_500), null);

  // Subsequent genuine exit removes it cleanly and presents `exited`!
  const afterRealExit = mergeOptimisticAgents(hostId, [existing], t0 + 27_000);
  assert.deepEqual(afterRealExit.map((a) => a.key), [existing.key]);
  const exitPres = resolveMissingAgentPresentation({ agentKey: realAgent.key, now: t0 + 27_000 });
  assert.equal(exitPres.kind, "exited");
  assert.equal(exitPres.headerLabel, "这个 Agent 已经结束了");

  // Failed pending spawn clears immediately.
  const failKey = `${hostId}/pending:trace-fail`;
  beginPendingSpawn(mkAgent(hostId, "pending:trace-fail", { key: failKey }), t0 + 28_000);
  failPendingSpawn(failKey);
  assert.equal(isPendingSpawnAgentKey(failKey), false);
  assert.equal(mergeOptimisticAgents(hostId, [existing], t0 + 28_100).some((a) => a.key === failKey), false);
});

test("locally attached PTY stays pinned through >60s hostd lag and still reflects genuine local-term://close exits immediately", () => {
  const hostId = "host-local";
  const t0 = 1_700_000_000_000;
  const existing = mkAgent(hostId, "t-existing");
  const localShell = mkAgent(hostId, "t-local-1");

  registerOptimisticAgent(localShell, undefined, t0);
  markLocalTerminalAttached(localShell.key);
  assert.equal(isLocalTerminalAttached(localShell.key), true);

  // Simulate hostd event loop stalled for 90 seconds: live local PTY MUST NEVER flash "已结束"!
  const at90s = mergeOptimisticAgents(hostId, [existing], t0 + 90_000);
  assert.equal(at90s.some((a) => a.key === localShell.key), true);
  assert.equal(resolveMissingAgentPresentation({ agentKey: localShell.key, now: t0 + 90_000 }).kind, "spawning");

  // Ref-counted split-pane attach/detach keeps pin until last pane detaches.
  markLocalTerminalAttached(localShell.key);
  markLocalTerminalDetached(localShell.key);
  assert.equal(isLocalTerminalAttached(localShell.key), true);

  // Deterministic `local-term://close` (real shell exit before hostd ever saw it) clears immediately!
  markLocalTerminalClosed(localShell.key);
  assert.equal(isLocalTerminalAttached(localShell.key), false);
  const afterClose = mergeOptimisticAgents(hostId, [existing], t0 + 90_100);
  assert.deepEqual(afterClose.map((a) => a.key), [existing.key]);
  assert.equal(resolveMissingAgentPresentation({ agentKey: localShell.key, now: t0 + 90_100 }).kind, "exited");
});

test("rapid 5-terminal concurrent burst preserves all 5 tabs across stale herdr.doc pulls without focus stealing or tab drops", async () => {
  const hostId = "host-burst";
  const dev: Device = { id: hostId, name: "Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 };
  const spaces: Record<string, SpaceInfo[]> = {
    [hostId]: [{ id: "sp-1", name: "demo", folder: "/workspace/demo", tabs: 1, terminals: 1, active: true }],
  };
  const existing = mkAgent(hostId, "t0", { isShell: false, harness: "claude", title: "Main" });
  const liveAgents: Agent[] = [existing];

  shellStore.set({ selectedSpace: `${hostId}\u0000demo` });

  let serverDoc: HerdrDoc = {
    spaces: [
      {
        id: "sp-1",
        name: "demo",
        folder: "/workspace/demo",
        tabs: [{ id: "tb0", name: "Main", root: { id: "p0", type: "block", content: { terminal: "t0" } } }],
      },
    ],
  };
  let serverVersion = 1;

  const transport: HerdrDocTransport = {
    async getDoc() {
      return { value: JSON.parse(JSON.stringify(serverDoc)), version: serverVersion };
    },
    async setDoc(_h, value, version) {
      serverDoc = JSON.parse(JSON.stringify(value));
      serverVersion = version + 1;
      return { ok: true, version: serverVersion };
    },
    getAgents: () => ({ [hostId]: liveAgents }),
    getSpaces: () => spaces,
    getDevices: () => ({ [hostId]: dev }),
    getLocalHostId: () => hostId,
  };

  const ctrl = createHerdrDocSyncController(transport, 5);
  try {
    await ctrl.syncHost(hostId);
    assert.equal(shellStore.get().tabs.length, 1);

    // Track minimum tab count across every single store emission to verify ZERO `N -> N-1 -> N` tab-drop flashes.
    const observedTabCounts: number[] = [];
    const unsub = shellStore.subscribe(() => {
      observedTabCounts.push(shellStore.get().tabs.length);
    });

    // Rapidly fire 5 terminal spawns (pending:1 .. pending:5), landing focus on #5.
    const pendingKeys: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const pKey = `${hostId}/pending:burst-${i}`;
      pendingKeys.push(pKey);
      const pAgent = mkAgent(hostId, `pending:burst-${i}`, { key: pKey });
      beginPendingSpawn(pAgent);
      liveAgents.unshift(pAgent);
      openAgentTab(pKey, "term", {
        followSpace: true,
        docMeta: { docHostId: hostId, docSpaceId: "sp-1", docSpaceName: "demo" },
      });
    }
    assert.equal(shellStore.get().tabs.length, 6);
    const activeTabAfterBurst = shellStore.get().active;
    assert.equal(activeTabAfterBurst, `a:${hostId}/pending:burst-5`);

    // A stale inbound herdr.doc pull while all 5 are still pending MUST preserve all 5 pending tabs + space metadata!
    await ctrl.syncHost(hostId, { forcePull: true });
    assert.equal(shellStore.get().tabs.length, 6);
    assert.equal(shellStore.get().active, activeTabAfterBurst);

    // Resolve all 5 out-of-order: [3, 1, 5, 2, 4].
    const order = [3, 1, 5, 2, 4];
    for (const idx of order) {
      const pKey = pendingKeys[idx - 1]!;
      const realId = `t-burst-${idx}`;
      const realKey = `${hostId}/hc:${realId}`;
      const realAgent = mkAgent(hostId, realId);
      completePendingSpawn(pKey, realAgent);
      const pIdx = liveAgents.findIndex((a) => a.key === pKey);
      if (pIdx >= 0) liveAgents.splice(pIdx, 1);
      liveAgents.unshift(realAgent);
      registerPendingTabPlacement(hostId, {
        terminalId: realId,
        agentKey: realKey,
        docSpaceId: "sp-1",
        docSpaceName: "demo",
        docTabId: `tb-burst-${idx}`,
        mode: "term",
      });
      replaceAgentTabInPlace(pKey, realKey, "term", {
        docHostId: hostId,
        docSpaceId: "sp-1",
        docSpaceName: "demo",
        docTabId: `tb-burst-${idx}`,
      });
    }

    // Active tab MUST have stayed on #5 (remapped from pending:burst-5 -> hc:t-burst-5), NEVER stolen by #2 or #4!
    assert.equal(shellStore.get().active, `a:${hostId}/hc:t-burst-5`);
    assert.equal(shellStore.get().tabs.length, 6);

    // Another stale doc pull (serverDoc STILL only has t0!) MUST keep ALL 5 newly created tabs atomically with ZERO drop!
    observedTabCounts.length = 0;
    await ctrl.syncHost(hostId, { forcePull: true });
    unsub();

    assert.equal(shellStore.get().tabs.length, 6, "all 5 rapid tabs + existing tab must survive stale doc pull");
    for (const count of observedTabCounts) {
      assert.ok(count >= 6, `tab count dipped to ${count} during doc reconcile (flash/unmount regression!)`);
    }
    const keys = shellStore
      .get()
      .tabs.flatMap((t) => tabLeaves(t).map((l) => (l.content.kind === "agent" ? l.content.agentKey : "")));
    for (let i = 1; i <= 5; i += 1) {
      assert.ok(keys.includes(`${hostId}/hc:t-burst-${i}`), `missing burst tab #${i}`);
      assert.equal(keys.includes(`${hostId}/pending:burst-${i}`), false, `stale pending key #${i} remained`);
    }

    // Closing one tab cleans up only that tab without losing siblings.
    const tab2 = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === `${hostId}/hc:t-burst-2`);
    assert.ok(tab2);
    closeTab(tab2.id);
    assert.equal(shellStore.get().tabs.length, 5);
  } finally {
    ctrl.reset();
  }
});

test("terminal spawn stream retry, scoped auto-chat toast dismissal, and absent-agent auto-chat disarm", () => {
  const hostId = "host-retry";
  const t0 = 1_700_000_000_000;
  const freshShell = mkAgent(hostId, "t-fresh");
  registerOptimisticAgent(freshShell, undefined, t0);

  // Active awaiting_sync agent retries up to bounded retry steps.
  for (let i = 0; i < TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS.length; i += 1) {
    assert.equal(shouldScheduleTerminalSpawnStreamRetry(freshShell.key, i, t0 + 100), true);
    assert.equal(computeTerminalSpawnStreamRetryDelayMs(i), TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS[i]);
  }
  assert.equal(
    shouldScheduleTerminalSpawnStreamRetry(freshShell.key, TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS.length, t0 + 100),
    false,
  );
  assert.equal(isPendingAgentKeyFormat(`${hostId}/pending:1`), true);
  assert.equal(shouldScheduleTerminalSpawnStreamRetry(`${hostId}/pending:1`, 0, t0 + 100), false);

  // Once explicitly cleared (killed/exited), terminal stream MUST NOT retry.
  clearOptimisticAgent(freshShell.key);
  assert.equal(shouldScheduleTerminalSpawnStreamRetry(freshShell.key, 0, t0 + 200), false);

  // Scoped toast dismissal notifies subscribers with exact scopeKey.
  const dismissed: string[] = [];
  const off = subscribeScopedToastDismiss((scope) => dismissed.push(scope));
  dismissScopedToasts("auto-chat:tab-1:p1");
  off();
  assert.deepEqual(dismissed, ["auto-chat:tab-1:p1"]);

  // Auto-chat disarm on agent_absent prevents delayed switch after missing-agent gap.
  const autoCtrl = createAutoChatSwitchController();
  autoCtrl.evaluate({
    agentKey: freshShell.key,
    agent: { key: freshShell.key, isShell: true, harness: "zsh", status: "idle" },
    autoSwitchEnabled: true,
    currentMode: "term",
    paneVisible: true,
    tabActive: true,
    documentVisible: true,
    windowFocused: true,
  });
  autoCtrl.evaluate({
    agentKey: freshShell.key,
    agent: { key: freshShell.key, isShell: false, harness: "claude-code", status: "idle", programPid: 4242 },
    autoSwitchEnabled: true,
    currentMode: "term",
    paneVisible: true,
    tabActive: true,
    documentVisible: true,
    windowFocused: true,
  });
  assert.equal(autoCtrl.getState(freshShell.key)?.armedFromBareShell, true);
  autoCtrl.disarm(freshShell.key, "agent_absent");
  assert.equal(autoCtrl.getState(freshShell.key)?.armedFromBareShell, false);
  const afterDisarm = autoCtrl.evaluate({
    agentKey: freshShell.key,
    agent: {
      key: freshShell.key,
      isShell: false,
      harness: "claude-code",
      status: "idle",
      programPid: 4242,
      sessionKey: "s-1",
      turn: 1,
    },
    autoSwitchEnabled: true,
    currentMode: "term",
    paneVisible: true,
    tabActive: true,
    documentVisible: true,
    windowFocused: true,
  });
  assert.equal(afterDisarm.action, "none");
});

test("rapid local out-of-order opens with activate:false keep newest spawn focused and track all pending tab keys", () => {
  assert.ok(MAX_RAPID_INFLIGHT_SPAWNS >= 5, "must support at least 5 concurrent rapid spawns");
  const hostId = "host-local-burst";
  shellStore.set({ selectedSpace: `${hostId}\u0000demo` });

  // Spawn #2 resolves first (newest -> activate: true), then slower Spawn #1 resolves later (activate: false).
  const key2 = `${hostId}/hc:t-local-2`;
  const key1 = `${hostId}/hc:t-local-1`;
  registerPendingTabPlacement(hostId, { terminalId: "t-local-2", agentKey: key2, docSpaceId: "sp-1", docSpaceName: "demo", mode: "term" });
  openAgentTab(key2, "term", { followSpace: true, activate: true, docMeta: { docHostId: hostId, docSpaceId: "sp-1", docSpaceName: "demo" } });
  assert.equal(shellStore.get().active, `a:${key2}`);

  registerPendingTabPlacement(hostId, { terminalId: "t-local-1", agentKey: key1, docSpaceId: "sp-1", docSpaceName: "demo", mode: "term" });
  openAgentTab(key1, "term", { followSpace: false, activate: false, docMeta: { docHostId: hostId, docSpaceId: "sp-1", docSpaceName: "demo" } });

  // Active tab MUST stay on newer Spawn #2, while both tabs exist and both keys are tracked in pending placements.
  assert.equal(shellStore.get().active, `a:${key2}`);
  assert.equal(shellStore.get().tabs.length, 2);
  const pendingSet = getPendingTabAgentKeys(hostId);
  assert.equal(pendingSet.has(key1), true);
  assert.equal(pendingSet.has(key2), true);
});
