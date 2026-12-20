import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  configKeySpec,
  type Agent,
  type SyncedUiStatePatchV1,
  type SyncedUiStateV1,
} from "@herdr-pocket/protocol";
import {
  AUTO_CHAT_UNDO_TOAST_DURATION_MS,
  attachAutoChatBlurDisarmListeners,
  autoChatSwitchController,
  buildAutoChatSwitchTelemetry,
  createAutoChatSwitchController,
  isAgentDeterministicallyReadyForAutoChat,
  isBareShellAgent,
  isForegroundWindowFocused,
  resetAutoChatSwitchControllerForTest,
  type AutoChatAgentSnapshot,
  type AutoChatEvalInput,
} from "../src/lib/autoChatSwitchController.ts";
import { canUseChatUi } from "../src/shell/agentInfo.ts";
import { flushLogsNow, logAction, logStore } from "../src/lib/log.ts";
import { liveStore } from "../src/lib/store.ts";
import {
  applyRemoteUiState,
  clearLocalEphemeralAgentViewMode,
  clearSyncedUiStateForTest,
  consumeRemoteChangedAgentModeKeys,
  flushPendingUiStatePatch,
  getLocalEphemeralAgentViewMode,
  recordLocalAgentViewMode,
  resolveSyncedAgentPaneMode,
  setLocalEphemeralAgentViewMode,
  setUiStateSyncTransport,
  syncedUiStateStore,
  withoutOutboundUiStateSync,
} from "../src/lib/uiStateSync.ts";
import { shouldAutoSwitchShellToChat } from "../src/shell/agentInfo.ts";
import {
  applySyncedAgentViewModes,
  closeTab,
  openAgentTab,
  setPaneAgentMode,
  shellStore,
  tabLeaves,
  undoAutoChatSwitchInPane,
} from "../src/shell/shellStore.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeAgent(
  overrides: Partial<Agent> & { key?: string; exitedToShell?: boolean; dormant?: boolean } = {},
): Agent & { exitedToShell?: boolean; dormant?: boolean } {
  const key = overrides.key ?? "host-a/hc:t5bt";
  return {
    key,
    deviceId: key.split("/")[0] ?? "host-a",
    source: "hc",
    localId: key.split(":")[1] ?? "t5bt",
    harness: "claude-code",
    title: "Claude Code",
    cwd: "/workspace/demo",
    status: "idle",
    isShell: false,
    programPid: 4201,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function foregroundInput(
  agent: AutoChatAgentSnapshot,
  overrides: Partial<AutoChatEvalInput> = {},
): AutoChatEvalInput {
  return {
    agentKey: agent.key,
    agent,
    autoSwitchEnabled: true,
    currentMode: "term",
    paneVisible: true,
    tabActive: true,
    paneFocused: true,
    documentVisible: true,
    windowFocused: true,
    ...overrides,
  };
}

function getPaneMode(tabId: string, leafId: string): "chat" | "term" | undefined {
  const tab = shellStore.get().tabs.find((t) => t.id === tabId);
  if (!tab) return undefined;
  const leaf = tabLeaves(tab).find((l) => l.id === leafId);
  return leaf?.content.kind === "agent" ? leaf.content.mode : undefined;
}

afterEach(() => {
  resetAutoChatSwitchControllerForTest();
  setUiStateSyncTransport(null);
  clearSyncedUiStateForTest();
  flushLogsNow();
  logStore.set({ entries: [] });
  liveStore.set({
    hasSnapshot: false,
    agents: {},
    spaces: {},
  });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    workbenchMode: "work",
    settings: null,
  });
});

describe("Auto-ChatUI deterministic timing, isolation, and anti-hijack controller", () => {
  test("1. 11:08 incident replay: 10x blocked/idle/interaction/subscreen jitter on existing running agent triggers 0 auto-switches and 0 outbound PATCHes", async () => {
    const sentPatches: SyncedUiStatePatchV1[] = [];
    setUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-incident", deviceId: "win-bg" }),
      fetchUiState: async () => ({ version: 1, rev: 1, updatedAt: 1 }),
      patchUiState: async (_s, _t, patch) => {
        sentPatches.push(patch);
        return { version: 1, rev: sentPatches.length + 1, updatedAt: Date.now() };
      },
    });

    const baseAgent = makeAgent({
      key: "host-a/hc:t5bt",
      harness: "claude-code",
      programPid: 7788,
      sessionKey: undefined,
      turn: 0,
      status: "idle",
    });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [baseAgent] }, spaces: {} });
    openAgentTab(baseAgent.key, "term");
    await flushPendingUiStatePatch();
    sentPatches.length = 0;
    const tab = shellStore.get().tabs[0]!;
    const leaf = tabLeaves(tab)[0]!;

    // Simulate background window + foreground window both observing 10 cycles of blocked/interaction/subscreen <-> idle
    const bgCtrl = createAutoChatSwitchController();
    const fgCtrl = createAutoChatSwitchController();
    let switchCount = 0;

    for (let i = 0; i < 10; i++) {
      const jitterStates: AutoChatAgentSnapshot[] = [
        makeAgent({
          key: baseAgent.key,
          programPid: 7788,
          status: "blocked",
          interaction: { kind: "permission", prompt: "Allow command?", source: "terminal" },
        }),
        makeAgent({
          key: baseAgent.key,
          programPid: 7788,
          status: "idle",
          subscreen: "model-picker",
        }),
        makeAgent({
          key: baseAgent.key,
          programPid: 7788,
          status: "idle",
          sessionKey: i >= 5 ? "claude:sess-existing" : undefined,
          turn: i >= 5 ? 2 : 0,
        }),
      ];

      for (const snap of jitterStates) {
        const bgDec = bgCtrl.evaluate(
          foregroundInput(snap, { documentVisible: false, windowFocused: false }),
        );
        const fgDec = fgCtrl.evaluate(foregroundInput(snap));
        if (bgDec.action === "switch_to_chat" || fgDec.action === "switch_to_chat") {
          switchCount += 1;
        }
      }
    }

    await flushPendingUiStatePatch();
    assert.equal(switchCount, 0, "Existing running agent jitter must NEVER arm or trigger auto-switch");
    assert.equal(getPaneMode(tab.id, leaf.id), "term");
    assert.equal(sentPatches.length, 0, "Zero outbound PATCH /v1/ui-state may be emitted");
  });

  test("2. Background hidden / unfocused window combinations: 0 triggers and 0 PATCH /v1/ui-state across all non-foreground states", async () => {
    const sentPatches: SyncedUiStatePatchV1[] = [];
    setUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-bg", deviceId: "mac-bg" }),
      fetchUiState: async () => ({ version: 1, rev: 1, updatedAt: 1 }),
      patchUiState: async (_s, _t, patch) => {
        sentPatches.push(patch);
        return { version: 1, rev: sentPatches.length + 1, updatedAt: Date.now() };
      },
    });

    const nonForegroundCombos: Array<{
      label: string;
      flags: Partial<AutoChatEvalInput>;
    }> = [
      { label: "paneVisible=false", flags: { paneVisible: false } },
      { label: "tabActive=false", flags: { tabActive: false } },
      { label: "paneFocused=false", flags: { paneFocused: false } },
      { label: "documentVisible=false (hidden)", flags: { documentVisible: false } },
      { label: "windowFocused=false (blurred)", flags: { windowFocused: false } },
      {
        label: "all hidden & blurred",
        flags: {
          paneVisible: false,
          tabActive: false,
          paneFocused: false,
          documentVisible: false,
          windowFocused: false,
        },
      },
    ];

    for (const combo of nonForegroundCombos) {
      // Subcase A: non-foreground from bare shell through agent ready
      const ctrlA = createAutoChatSwitchController();
      const shellSnap = makeAgent({ key: `host-a/hc:bg-a-${combo.label}`, isShell: true, harness: "zsh", programPid: undefined });
      const readySnap = makeAgent({
        key: shellSnap.key,
        isShell: false,
        harness: "claude-code",
        programPid: 6101,
        sessionKey: "claude:ready-bg",
        turn: 1,
      });
      assert.equal(ctrlA.evaluate(foregroundInput(shellSnap, combo.flags)).action, "none");
      const decA = ctrlA.evaluate(foregroundInput(readySnap, combo.flags));
      assert.equal(decA.action, "none", `Subcase A (${combo.label}) must not switch`);

      // Subcase B: armed in foreground, then window becomes hidden/unfocused before readiness arrives
      const ctrlB = createAutoChatSwitchController();
      const shellB = makeAgent({ key: `host-a/hc:bg-b-${combo.label}`, isShell: true, harness: "zsh", programPid: undefined });
      const bootingB = makeAgent({
        key: shellB.key,
        isShell: false,
        harness: "claude-code",
        programPid: 6102,
        sessionKey: undefined,
        turn: 0,
      });
      const readyB = makeAgent({
        key: shellB.key,
        isShell: false,
        harness: "claude-code",
        programPid: 6102,
        sessionKey: "claude:ready-b",
        turn: 1,
      });
      assert.equal(ctrlB.evaluate(foregroundInput(shellB)).action, "none");
      assert.equal(ctrlB.evaluate(foregroundInput(bootingB)).action, "none");
      const decB = ctrlB.evaluate(foregroundInput(readyB, combo.flags));
      assert.equal(decB.action, "none", `Subcase B (${combo.label}) must not switch while hidden/unfocused`);

      // Even if window later regains foreground, it must NOT produce a delayed surprise hijack
      const afterRefocus = ctrlB.evaluate(foregroundInput(readyB));
      assert.equal(afterRefocus.action, "none", `Subcase B (${combo.label}) must stay disarmed after refocus`);
    }

    // Verify document visibility/focus helper directly
    assert.deepEqual(isForegroundWindowFocused(null), {
      documentVisible: false,
      windowFocused: false,
      isForeground: false,
    });
    assert.deepEqual(
      isForegroundWindowFocused({ visibilityState: "hidden", hasFocus: () => true }),
      { documentVisible: false, windowFocused: true, isForeground: false },
    );
    assert.deepEqual(
      isForegroundWindowFocused({ visibilityState: "visible", hasFocus: () => false }),
      { documentVisible: true, windowFocused: false, isForeground: false },
    );
    assert.deepEqual(
      isForegroundWindowFocused({ visibilityState: "visible", hasFocus: () => true }),
      { documentVisible: true, windowFocused: true, isForeground: true },
    );

    await flushPendingUiStatePatch();
    assert.equal(sentPatches.length, 0);
  });

  test("3. Foreground bare-shell -> new agent switch is strictly local (0 agentViewModes, 0 defaultAgentViewMode, 0 PATCH) and One-Shot", async () => {
    const sentPatches: SyncedUiStatePatchV1[] = [];
    setUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-fg", deviceId: "mac-fg" }),
      fetchUiState: async () => ({ version: 1, rev: 1, updatedAt: 1 }),
      patchUiState: async (_s, _t, patch) => {
        sentPatches.push(patch);
        return { version: 1, rev: sentPatches.length + 1, updatedAt: Date.now() };
      },
    });

    const key = "host-a/hc:fg1";
    const shellSnap = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined });
    const readySnap = makeAgent({
      key,
      isShell: false,
      harness: "claude-code",
      programPid: 5101,
      sessionKey: "claude:fg-sess-1",
      turn: 1,
    });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [shellSnap] }, spaces: {} });
    openAgentTab(key, "term");
    await flushPendingUiStatePatch();
    sentPatches.length = 0;
    const tab = shellStore.get().tabs[0]!;
    const leaf = tabLeaves(tab)[0]!;

    // 1. Observe bare shell
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(shellSnap)).action, "none");

    // 2. Agent launches and becomes deterministically ready in foreground
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [readySnap] }, spaces: {} });
    const decision = autoChatSwitchController.evaluate(foregroundInput(readySnap));
    assert.equal(decision.action, "switch_to_chat");
    assert.equal(shouldAutoSwitchShellToChat(false, true, true, "term"), true);

    // Execute the exact production isolation path from ShellWork.tsx
    withoutOutboundUiStateSync(() => {
      setPaneAgentMode(tab.id, leaf.id, "chat");
    });
    await flushPendingUiStatePatch();

    assert.equal(getPaneMode(tab.id, leaf.id), "chat", "Local pane switches to ChatUI");
    assert.equal(
      syncedUiStateStore.get().state.agentViewModes?.[key],
      undefined,
      "Auto-switch must NOT write agentViewModes",
    );
    assert.equal(
      syncedUiStateStore.get().state.defaultAgentViewMode,
      undefined,
      "Auto-switch must NOT write defaultAgentViewMode",
    );
    assert.equal(sentPatches.length, 0, "Auto-switch must NOT emit PATCH /v1/ui-state");

    // 3. One-shot invariant: same launch must NEVER trigger a second time even if evaluated in term mode
    const secondEval = autoChatSwitchController.evaluate(foregroundInput(readySnap, { currentMode: "term" }));
    assert.equal(secondEval.action, "none", "Same launch cycle must be strictly One-Shot");
  });

  test("4. Sticky manual-term lock per (agentKey, programPid) across manual click, Mod+E, remote sync, and undo toast; unlocks ONLY after bare shell + new programPid", async () => {
    const key = "host-a/hc:lock1";
    const shell1 = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined });
    const agentPid1 = makeAgent({
      key,
      isShell: false,
      harness: "claude-code",
      programPid: 8101,
      sessionKey: "claude:pid-8101",
      turn: 1,
    });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [shell1] }, spaces: {} });
    openAgentTab(key, "term");
    const tab = shellStore.get().tabs[0]!;
    const leaf = tabLeaves(tab)[0]!;

    // Bare shell -> launch PID 8101 -> auto-switches once
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(shell1)).action, "none");
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [agentPid1] }, spaces: {} });
    const firstSwitch = autoChatSwitchController.evaluate(foregroundInput(agentPid1));
    assert.equal(firstSwitch.action, "switch_to_chat");
    withoutOutboundUiStateSync(() => {
      setPaneAgentMode(tab.id, leaf.id, "chat");
    });

    // User clicks "切回终端" undo toast (or manual button / Mod+E) -> records sticky manualTermLock(key, 8101)
    autoChatSwitchController.recordManualTermLock(key, firstSwitch.programPid);
    setPaneAgentMode(tab.id, leaf.id, "term");
    assert.equal(getPaneMode(tab.id, leaf.id), "term");
    assert.equal(autoChatSwitchController.getState(key)?.manualTermLock?.programPid, 8101);

    // Same PID jitter (blocked -> idle, subscreen, transient exitedToShell glitch with SAME PID 8101) -> 0 switches!
    const blocked8101 = makeAgent({ key, programPid: 8101, status: "blocked", sessionKey: "claude:pid-8101", turn: 1 });
    const glitchExit = makeAgent({ key, programPid: 8101, exitedToShell: true });
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(blocked8101)).action, "none");
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(agentPid1)).action, "none");
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(glitchExit)).action, "none");
    assert.equal(
      autoChatSwitchController.evaluate(foregroundInput(agentPid1)).action,
      "none",
      "Transient exitedToShell returning to the SAME programPid 8101 must remain locked",
    );

    // Also verify remote ui_state sync to "terminal" locks an armed launch via applySyncedAgentViewModes
    const keySync = "host-a/hc:lock-sync";
    const shellSync = makeAgent({ key: keySync, isShell: true, harness: "zsh", programPid: undefined });
    const bootSync = makeAgent({ key: keySync, isShell: false, harness: "codex", programPid: 8202, sessionKey: undefined, turn: 0 });
    const readySync = makeAgent({ key: keySync, isShell: false, harness: "codex", programPid: 8202, sessionKey: "codex:8202", turn: 1 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [agentPid1, bootSync] }, spaces: {} });
    openAgentTab(keySync, "term");
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(shellSync)).action, "none");
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(bootSync)).action, "none");
    assert.equal(autoChatSwitchController.getState(keySync)?.armedFromBareShell, true);
    applyRemoteUiState(
      {
        version: 1,
        rev: 12,
        agentViewModes: { [keySync]: "terminal" },
        updatedAt: 50_000,
      },
      { selfDeviceId: "mac-local" },
    );
    applySyncedAgentViewModes(syncedUiStateStore.get().state);
    assert.equal(autoChatSwitchController.getState(keySync)?.manualTermLock?.programPid, 8202);
    assert.equal(
      autoChatSwitchController.evaluate(foregroundInput(readySync)).action,
      "none",
      "Remote sync to terminal must lock PID 8202 and prevent auto-switch back to ChatUI",
    );

    // Now on key (`lock1`): genuinely exit to bare shell AND start a brand-new programPid 8303 -> unlocks & fires ONCE!
    const exitedShell = makeAgent({ key, isShell: false, harness: "claude-code", exitedToShell: true, programPid: undefined });
    const newPidAgent = makeAgent({
      key,
      isShell: false,
      harness: "codex",
      programPid: 8303,
      sessionKey: "codex:pid-8303",
      turn: 1,
    });
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(exitedShell)).action, "none");
    const relaunchDecision = autoChatSwitchController.evaluate(foregroundInput(newPidAgent));
    assert.equal(relaunchDecision.action, "switch_to_chat", "New launch with new programPid after real bare shell must fire once");
    assert.equal(relaunchDecision.programPid, 8303);
    assert.equal(
      autoChatSwitchController.evaluate(foregroundInput(newPidAgent)).action,
      "none",
      "Relaunch switch is strictly One-Shot",
    );
  });

  test("5. Terminal keyboard interaction disarms armed agent launch immediately, while typing launch command in bare shell does not", () => {
    const ctrl = createAutoChatSwitchController();
    const key = "host-a/hc:kbd1";
    const bareShell = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined });
    const booting = makeAgent({ key, isShell: false, harness: "claude-code", programPid: 9101, sessionKey: undefined, turn: 0 });
    const ready = makeAgent({ key, isShell: false, harness: "claude-code", programPid: 9101, sessionKey: "claude:kbd-ready", turn: 1 });

    // Typing `claude\r` while STILL in bare shell must NOT disarm the upcoming launch
    assert.equal(ctrl.evaluate(foregroundInput(bareShell)).action, "none");
    assert.equal(ctrl.notifyTerminalUserInput(key), false, "Bare-shell keystrokes must not disarm upcoming launch");

    // Agent spawns -> armed
    assert.equal(ctrl.evaluate(foregroundInput(booting)).action, "none");
    assert.equal(ctrl.getState(key)?.armedFromBareShell, true);

    // User types inside the launched agent terminal -> immediately disarms!
    assert.equal(ctrl.notifyTerminalUserInput(key), true, "Post-launch terminal input must disarm immediately");
    assert.equal(ctrl.getState(key)?.armedFromBareShell, false);

    // Even when sessionKey binds and turn > 0, never steal the user's terminal
    const afterReady = ctrl.evaluate(foregroundInput(ready));
    assert.equal(afterReady.action, "none");
    assert.equal(afterReady.reason, "terminal_user_input");
  });

  test("6. Deterministic readiness abolishes 1.8s blind jump: Uniflo harnesses with hasSessionKey=false && turn=0 stay in term past 10s/+24h until real sessionKey or turn > 0", () => {
    const harnesses = ["claude-code", "codex", "codebuddy", "omp", "gemini"] as const;
    for (const harness of harnesses) {
      const ctrl = createAutoChatSwitchController();
      const key = `host-a/hc:det-${harness}`;
      const bareShell = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined });
      assert.equal(ctrl.evaluate(foregroundInput(bareShell)).action, "none");

      // Simulate 25 snapshots spanning > 10s and +24h clock jumps with hasSessionKey=false && turn=0
      const offsetsMs = [0, 100, 500, 1_800, 2_500, 5_000, 10_000, 60_000, 86_400_000];
      for (const dt of offsetsMs) {
        const unbound = makeAgent({
          key,
          harness,
          programPid: 9201,
          sessionKey: undefined,
          turn: 0,
          status: "idle",
          updatedAt: 1_700_000_000_000 + dt,
        });
        assert.equal(isAgentDeterministicallyReadyForAutoChat(unbound), false);
        const dec = ctrl.evaluate(foregroundInput(unbound));
        assert.equal(dec.action, "none", `${harness} at +${dt}ms with unbound session must NEVER blind-jump`);
      }

      // Blocked / interaction / subscreen with sessionKey must still NOT switch
      const blockedWithKey = makeAgent({
        key,
        harness,
        programPid: 9201,
        sessionKey: `${harness}:bound-1`,
        turn: 1,
        status: "blocked",
      });
      assert.equal(ctrl.evaluate(foregroundInput(blockedWithKey)).action, "none");

      const subscreenWithKey = makeAgent({
        key,
        harness,
        programPid: 9201,
        sessionKey: `${harness}:bound-1`,
        turn: 1,
        status: "idle",
        subscreen: "trust-modal",
      });
      assert.equal(ctrl.evaluate(foregroundInput(subscreenWithKey)).action, "none");

      // Real sessionKey bound (or turn > 0) cleanly without blockers -> switches ONCE!
      const ready = makeAgent({
        key,
        harness,
        programPid: 9201,
        sessionKey: `${harness}:bound-1`,
        turn: 0,
        status: "idle",
      });
      const switched = ctrl.evaluate(foregroundInput(ready));
      assert.equal(switched.action, "switch_to_chat", `${harness} should switch once sessionKey binds`);
      assert.equal(switched.hasSessionKey, true);
    }
  });

  test("7. Cold-start protection: opening an existing non-shell agent in term mode never auto-switches across repeated updates and time advances", () => {
    const ctrl = createAutoChatSwitchController();
    const key = "host-a/hc:cold-existing";
    for (const dt of [0, 500, 2_000, 15_000, 3_600_000]) {
      const existing = makeAgent({
        key,
        harness: "claude-code",
        isShell: false,
        programPid: 9301,
        sessionKey: "claude:already-running",
        turn: 4,
        status: "idle",
        updatedAt: 1_700_000_000_000 + dt,
      });
      const dec = ctrl.evaluate(foregroundInput(existing));
      assert.equal(dec.action, "none");
      assert.equal(dec.reason, "cold_start_non_shell");
    }
  });

  test("8. Telemetry fields and settings copy alignment (zero banned words, full ui.auto_chat_switch fields)", async () => {
    const ctrl = createAutoChatSwitchController();
    const key = "host-a/hc:telemetry-1";
    const shell = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined });
    const ready = makeAgent({
      key,
      isShell: false,
      harness: "claude-code",
      programPid: 9401,
      sessionKey: "claude:tele-1",
      turn: 2,
      status: "idle",
    });

    assert.equal(ctrl.evaluate(foregroundInput(shell)).action, "none");
    const dec = ctrl.evaluate(foregroundInput(ready));
    assert.equal(dec.action, "switch_to_chat");

    const payload = buildAutoChatSwitchTelemetry(dec);
    assert.deepEqual(payload, {
      agentKey: key,
      harness: "claude-code",
      programPid: 9401,
      armedFromBareShell: true,
      windowVisible: true,
      hasSessionKey: true,
      turn: 2,
    });

    logAction("ui", "ui.auto_chat_switch", payload);
    flushLogsNow();
    const entry = logStore.get().entries.find((e) => e.scope === "ui" && e.msg === "ui.auto_chat_switch");
    assert.ok(entry, "ui.auto_chat_switch entry must be recorded in logStore");
    assert.equal(entry.data?.agentKey, key);
    assert.equal(entry.data?.programPid, 9401);
    assert.equal(entry.data?.armedFromBareShell, true);
    assert.equal(entry.data?.windowVisible, true);
    assert.equal(entry.data?.hasSessionKey, true);
    assert.equal(entry.data?.turn, 2);

    // Protocol copy check (keeps protected label, accurate doc, zero forbidden words)
    const spec = configKeySpec("terminal.autoSwitchToChat");
    assert.ok(spec);
    assert.equal(spec.label, "终端启动 Agent 后自动切换对话视图");
    assert.match(spec.doc, /foreground/i);
    assert.match(spec.doc, /one-shot/i);
    assert.match(spec.doc, /broadcast/i);
    assert.doesNotMatch(spec.label + spec.doc, /配置/);
    assert.ok(AUTO_CHAT_UNDO_TOAST_DURATION_MS > 0);
  });

  test("9. PBT (300 seeded runs): controller invariants hold under arbitrary interleaved shell/agent/focus/lock/input event streams", () => {
    const genStream = makeGen((rng) => {
      const steps = Array.from({ length: 18 }, () => ({
        op: rng.pick([
          "eval_shell",
          "eval_agent",
          "eval_agent",
          "eval_agent",
          "manual_lock",
          "term_input",
        ] as const),
        pid: rng.pick([1001, 1002, 1003, undefined] as const),
        hasSessionKey: rng.bool(),
        turn: rng.pick([0, 0, 1, 2] as const),
        blocked: rng.bool(),
        interaction: rng.bool(),
        subscreen: rng.bool(),
        paneVisible: rng.bool(),
        tabActive: rng.bool(),
        paneFocused: rng.bool(),
        documentVisible: rng.bool(),
        windowFocused: rng.bool(),
        autoSwitchEnabled: rng.bool(),
        currentMode: rng.pick(["term", "term", "chat"] as const),
      }));
      return { value: steps, children: () => [] };
    });

    assertProperty(
      genStream,
      (steps) => {
        const ctrl = createAutoChatSwitchController();
        const key = "host-pbt/hc:p1";
        let everSawBareShell = false;
        let lastKnownPid: number | null = null;
        let switchesInCurrentNonShellRun = 0;

        for (const step of steps) {
          if (step.op === "manual_lock") {
            ctrl.recordManualTermLock(key, lastKnownPid);
            continue;
          }
          if (step.op === "term_input") {
            ctrl.notifyTerminalUserInput(key);
            continue;
          }

          const isShell = step.op === "eval_shell";
          const snap = makeAgent({
            key,
            isShell,
            harness: isShell ? "zsh" : "claude-code",
            programPid: isShell ? undefined : step.pid,
            sessionKey: !isShell && step.hasSessionKey ? "claude:pbt" : undefined,
            turn: isShell ? 0 : step.turn,
            status: step.blocked ? "blocked" : "idle",
            ...(step.interaction
              ? { interaction: { kind: "permission" as const, prompt: "Trust?", source: "terminal" as const } }
              : {}),
            ...(step.subscreen ? { subscreen: "panel" } : {}),
          });

          if (isBareShellAgent(snap)) {
            everSawBareShell = true;
            lastKnownPid = null;
            switchesInCurrentNonShellRun = 0;
          } else if (typeof snap.programPid === "number" && snap.programPid > 0) {
            lastKnownPid = snap.programPid;
          }

          const dec = ctrl.evaluate({
            agentKey: key,
            agent: snap,
            autoSwitchEnabled: step.autoSwitchEnabled,
            currentMode: step.currentMode,
            paneVisible: step.paneVisible,
            tabActive: step.tabActive,
            paneFocused: step.paneFocused,
            documentVisible: step.documentVisible,
            windowFocused: step.windowFocused,
          });

          if (dec.action === "switch_to_chat") {
            assert.equal(everSawBareShell, true, "Must NEVER switch without prior bare shell");
            assert.equal(step.autoSwitchEnabled, true, "Must NEVER switch when disabled");
            assert.equal(step.currentMode, "term", "Must NEVER switch unless in term mode");
            assert.equal(
              step.paneVisible && step.tabActive && step.paneFocused && step.documentVisible && step.windowFocused,
              true,
              "Must NEVER switch unless foreground visible & focused",
            );
            assert.equal(isAgentDeterministicallyReadyForAutoChat(snap), true, "Must be deterministically ready");
            assert.equal(dec.armedFromBareShell, true);
            assert.equal(dec.windowVisible, true);
            switchesInCurrentNonShellRun += 1;
            assert.equal(switchesInCurrentNonShellRun, 1, "Must switch at most ONCE per bare-shell -> agent launch");
          }
        }
      },
      { name: "auto-chatui-deterministic-controller-pbt", runs: 300 },
    );
  });

  test("10. [P0-1] Local ephemeral override beats stale agentViewModes on relaunch & startup-gate defer with 0 PATCH, and clears on manual toggle or incoming remote sync", async () => {
    const sentPatches: SyncedUiStatePatchV1[] = [];
    let serverState: SyncedUiStateV1 = { version: 1, rev: 1, updatedAt: 1 };
    setUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-eph", deviceId: "mac-eph" }),
      fetchUiState: async () => serverState,
      patchUiState: async (_s, _t, patch) => {
        sentPatches.push(patch);
        serverState = {
          ...serverState,
          rev: serverState.rev + 1,
          defaultAgentViewMode: patch.defaultAgentViewMode ?? serverState.defaultAgentViewMode,
          agentViewModes: {
            ...(serverState.agentViewModes ?? {}),
            ...(patch.agentViewModes as Record<string, "chat" | "terminal"> | undefined),
          },
          updatedAt: Date.now(),
        };
        return serverState;
      },
    });

    const key = "host-a/hc:eph1";
    const oldAgent = makeAgent({ key, programPid: 7101, sessionKey: "claude:old-7101", turn: 2 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [oldAgent] }, spaces: {} });
    openAgentTab(key, "chat");
    const tab = shellStore.get().tabs[0]!;
    const leaf = tabLeaves(tab)[0]!;

    // User previously switched manually to terminal -> agentViewModes[key] === "terminal"
    setPaneAgentMode(tab.id, leaf.id, "term");
    await flushPendingUiStatePatch();
    assert.equal(syncedUiStateStore.get().state.agentViewModes?.[key], "terminal");
    sentPatches.length = 0;

    // Pane exits to bare shell and launches a brand-new agent (new PID 7202, new sessionKey)
    const bareShell = makeAgent({ key, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined, turn: 0 });
    const newAgent = makeAgent({ key, isShell: false, harness: "claude-code", programPid: 7202, sessionKey: "claude:new-7202", turn: 1 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [bareShell] }, spaces: {} });
    clearLocalEphemeralAgentViewMode(key);
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(bareShell)).action, "none");

    liveStore.set({ hasSnapshot: true, agents: { "host-a": [newAgent] }, spaces: {} });
    const dec = autoChatSwitchController.evaluate(foregroundInput(newAgent));
    assert.equal(dec.action, "switch_to_chat");

    // Production ShellWork path: local ephemeral override + suppressed setPaneAgentMode
    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(dec.agentKey, "chat");
      setPaneAgentMode(tab.id, leaf.id, "chat");
    });
    await flushPendingUiStatePatch();

    // Effective resolved mode MUST be "chat" even though synced agentViewModes[key] stays "terminal" with 0 PATCH!
    assert.equal(resolveSyncedAgentPaneMode(key, true, getPaneMode(tab.id, leaf.id), "term"), "chat");
    assert.equal(syncedUiStateStore.get().state.agentViewModes?.[key], "terminal");
    assert.equal(sentPatches.length, 0, "Local ephemeral auto-switch must emit 0 PATCH /v1/ui-state");

    // Unchanged remote broadcast (agentViewModes[key] still "terminal") MUST preserve local ephemeral "chat"
    applyRemoteUiState(
      {
        version: 1,
        rev: 20,
        agentViewModes: { [key]: "terminal" },
        lastFocus: { workbenchMode: "work", selectedAgentKey: "host-a/hc:other", updatedAt: 90_000, sourceDeviceId: "mac-other" },
        updatedAt: 90_000,
      },
      { selfDeviceId: "mac-eph" },
    );
    assert.deepEqual(syncedUiStateStore.get().remoteChangedAgentModeKeys, []);
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
      onlyKeys: syncedUiStateStore.get().remoteChangedAgentModeKeys,
    });
    assert.equal(getLocalEphemeralAgentViewMode(key), "chat");
    assert.equal(resolveSyncedAgentPaneMode(key, true, getPaneMode(tab.id, leaf.id), "term"), "chat");

    // Genuine remote value change ("terminal" -> "chat") clears local ephemeral override and applies cleanly
    applyRemoteUiState(
      {
        version: 1,
        rev: 21,
        agentViewModes: { [key]: "chat" },
        updatedAt: 95_000,
      },
      { selfDeviceId: "mac-eph" },
    );
    assert.deepEqual(syncedUiStateStore.get().remoteChangedAgentModeKeys, [key]);
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
      onlyKeys: syncedUiStateStore.get().remoteChangedAgentModeKeys,
    });
    assert.equal(getLocalEphemeralAgentViewMode(key), undefined);
    assert.equal(resolveSyncedAgentPaneMode(key, true, getPaneMode(tab.id, leaf.id), "term"), "chat");
    sentPatches.length = 0;

    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(key, "term");
      setPaneAgentMode(tab.id, leaf.id, "term");
    });
    await flushPendingUiStatePatch();
    assert.equal(resolveSyncedAgentPaneMode(key, true, getPaneMode(tab.id, leaf.id), "term"), "term");
    assert.equal(syncedUiStateStore.get().state.agentViewModes?.[key], "chat");
    assert.equal(sentPatches.length, 0, "Local defer_to_term must emit 0 PATCH /v1/ui-state");

    // Manual toggle clears local ephemeral override cleanly
    setPaneAgentMode(tab.id, leaf.id, "chat");
    assert.equal(getLocalEphemeralAgentViewMode(key), undefined);
    assert.equal(resolveSyncedAgentPaneMode(key, true, getPaneMode(tab.id, leaf.id), "term"), "chat");
  });

  test("11. [P0-3] window blur & visibilitychange disarm immediately; null-PID lock with sessionKey survives transient exitedToShell jitter returning with new PID", () => {
    // Part A: blur & visibilitychange disarm listeners
    const ctrlA = createAutoChatSwitchController();
    const keyBlur = "host-a/hc:blur-disarm";
    const winListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    let mockVis: DocumentVisibilityState = "visible";

    const fakeWin = {
      addEventListener: (ev: string, fn: EventListener) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: EventListener) => {
        winListeners.get(ev)?.delete(fn);
      },
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;

    const fakeDoc = {
      get visibilityState() {
        return mockVis;
      },
      addEventListener: (ev: string, fn: EventListener) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: EventListener) => {
        docListeners.get(ev)?.delete(fn);
      },
    } as unknown as Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

    const detach = attachAutoChatBlurDisarmListeners(keyBlur, ctrlA, fakeWin, fakeDoc);
    const bare1 = makeAgent({ key: keyBlur, isShell: true, harness: "zsh", programPid: undefined });
    const boot1 = makeAgent({ key: keyBlur, isShell: false, harness: "claude-code", programPid: 9501, sessionKey: undefined, turn: 0 });
    const ready1 = makeAgent({ key: keyBlur, isShell: false, harness: "claude-code", programPid: 9501, sessionKey: "claude:9501", turn: 1 });

    assert.equal(ctrlA.evaluate(foregroundInput(bare1)).action, "none");
    assert.equal(ctrlA.evaluate(foregroundInput(boot1)).action, "none");
    assert.equal(ctrlA.getState(keyBlur)?.armedFromBareShell, true);

    // Window blurs -> immediately disarmed even before any snapshot arrives
    for (const fn of winListeners.get("blur") ?? []) fn(new Event("blur"));
    assert.equal(ctrlA.getState(keyBlur)?.armedFromBareShell, false);
    assert.equal(ctrlA.getState(keyBlur)?.lastDisarmReason, "window_blurred");
    // Later refocus + readiness MUST NOT hijack
    assert.equal(ctrlA.evaluate(foregroundInput(ready1)).action, "none");

    // Re-arm via bare shell -> new PID, then document visibilitychange -> hidden
    const bare2 = makeAgent({ key: keyBlur, isShell: true, harness: "zsh", programPid: undefined });
    const boot2 = makeAgent({ key: keyBlur, isShell: false, harness: "codex", programPid: 9502, sessionKey: undefined, turn: 0 });
    const ready2 = makeAgent({ key: keyBlur, isShell: false, harness: "codex", programPid: 9502, sessionKey: "codex:9502", turn: 1 });
    assert.equal(ctrlA.evaluate(foregroundInput(bare2)).action, "none");
    assert.equal(ctrlA.evaluate(foregroundInput(boot2)).action, "none");
    assert.equal(ctrlA.getState(keyBlur)?.armedFromBareShell, true);

    mockVis = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn(new Event("visibilitychange"));
    assert.equal(ctrlA.getState(keyBlur)?.armedFromBareShell, false);
    mockVis = "visible";
    assert.equal(ctrlA.evaluate(foregroundInput(ready2)).action, "none");
    detach();

    // Part B: null-PID lock with sessionKey survives transient exitedToShell jitter returning with newly populated PID
    const ctrlB = createAutoChatSwitchController();
    const keySess = "host-a/hc:null-pid-sess";
    const sBare = makeAgent({ key: keySess, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined });
    const sNullPid = makeAgent({ key: keySess, isShell: false, harness: "claude-code", programPid: undefined, sessionKey: "claude:sticky-sess", turn: 1 });
    assert.equal(ctrlB.evaluate(foregroundInput(sBare)).action, "none");
    assert.equal(ctrlB.evaluate(foregroundInput(sNullPid)).action, "switch_to_chat");

    // User switches back to terminal while programPid is still null/undefined!
    ctrlB.recordManualTermLock(keySess, null, "claude:sticky-sess");
    assert.equal(ctrlB.getState(keySess)?.manualTermLock?.programPid, null);
    assert.equal(ctrlB.getState(keySess)?.manualTermLock?.sessionKey, "claude:sticky-sess");

    // Transient exitedToShell glitch followed immediately by SAME sessionKey with newly populated PID 9601
    const sGlitch = makeAgent({ key: keySess, isShell: false, harness: "claude-code", exitedToShell: true, programPid: undefined, sessionKey: undefined });
    const sReturnedSameSess = makeAgent({ key: keySess, isShell: false, harness: "claude-code", programPid: 9601, sessionKey: "claude:sticky-sess", turn: 1 });
    assert.equal(ctrlB.evaluate(foregroundInput(sGlitch)).action, "none");
    assert.equal(
      ctrlB.evaluate(foregroundInput(sReturnedSameSess)).action,
      "none",
      "Same sessionKey returning with newly populated PID after transient exitedToShell must stay locked",
    );

    // Also test 1-frame-delayed sessionKey return (frame 1 has PID 9602 + sessionKey=undefined, frame 2 restores same sessionKey!)
    const sGlitch2 = makeAgent({ key: keySess, isShell: false, harness: "claude-code", exitedToShell: true, programPid: undefined, sessionKey: undefined });
    const sDelayedBoot = makeAgent({ key: keySess, isShell: false, harness: "claude-code", programPid: 9602, sessionKey: undefined, turn: 0 });
    const sDelayedSameSess = makeAgent({ key: keySess, isShell: false, harness: "claude-code", programPid: 9602, sessionKey: "claude:sticky-sess", turn: 1 });
    assert.equal(ctrlB.evaluate(foregroundInput(sGlitch2)).action, "none");
    assert.equal(ctrlB.evaluate(foregroundInput(sDelayedBoot)).action, "none");
    assert.equal(
      ctrlB.evaluate(foregroundInput(sDelayedSameSess)).action,
      "none",
      "Delayed return of locked sessionKey must re-lock and disarm immediately",
    );

    // Real bare-shell exit + genuinely new PID & new sessionKey unlocks and triggers ONCE
    const sRealExit = makeAgent({ key: keySess, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined });
    const sBrandNew = makeAgent({ key: keySess, isShell: false, harness: "codex", programPid: 9701, sessionKey: "codex:brand-new", turn: 1 });
    assert.equal(ctrlB.evaluate(foregroundInput(sRealExit)).action, "none");
    const unlocked = ctrlB.evaluate(foregroundInput(sBrandNew));
    assert.equal(unlocked.action, "switch_to_chat");
    assert.equal(unlocked.programPid, 9701);
  });

  test("12. [P1-1 & P1-2] Undo toast validates target pane identity, effective mode aligns Mod+E, and .toast-action-btn uses only defined tokens.css variables", () => {
    const key1 = "host-a/hc:undo-target-1";
    const key2 = "host-a/hc:undo-target-2";
    const a1 = makeAgent({ key: key1, programPid: 9801, sessionKey: "claude:undo-1", turn: 1 });
    const a2 = makeAgent({ key: key2, programPid: 9802, sessionKey: "claude:undo-2", turn: 1 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [a1, a2] }, spaces: {} });

    openAgentTab(key1, "term");
    const tab1 = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === key1)!;
    const leaf1 = tabLeaves(tab1)[0]!;

    // Simulate local auto-switch on tab1/leaf1 (with prior synced "terminal")
    applyRemoteUiState(
      { version: 1, rev: 30, agentViewModes: { [key1]: "terminal" }, updatedAt: 100_000 },
      { selfDeviceId: "mac-local" },
    );
    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(key1, "chat");
      setPaneAgentMode(tab1.id, leaf1.id, "chat");
    });
    assert.equal(resolveSyncedAgentPaneMode(key1, true, getPaneMode(tab1.id, leaf1.id), "term"), "chat");

    // Wrong expectedAgentKey must be rejected without touching tab1
    assert.equal(undoAutoChatSwitchInPane(tab1.id, leaf1.id, key2, 9802, "claude:undo-2"), false);
    assert.equal(resolveSyncedAgentPaneMode(key1, true, getPaneMode(tab1.id, leaf1.id), "term"), "chat");

    // Matching target succeeds: reverts to term, clears ephemeral override, and records manualTermLock
    assert.equal(undoAutoChatSwitchInPane(tab1.id, leaf1.id, key1, 9801, "claude:undo-1"), true);
    assert.equal(getPaneMode(tab1.id, leaf1.id), "term");
    assert.equal(getLocalEphemeralAgentViewMode(key1), undefined);
    assert.equal(autoChatSwitchController.getState(key1)?.manualTermLock?.programPid, 9801);
    assert.equal(autoChatSwitchController.getState(key1)?.manualTermLock?.sessionKey, "claude:undo-1");

    // Closed tab must be rejected cleanly
    closeTab(tab1.id);
    assert.equal(undoAutoChatSwitchInPane(tab1.id, leaf1.id, key1, 9801, "claude:undo-1"), false);

    // CSS token integrity: EVERY var(--*) in .toast-action-btn blocks must exist in tokens.css (or runtime --ts)
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const tokensCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/tokens.css"), "utf8");
    const definedTokens = new Set<string>(["--ts"]);
    for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      definedTokens.add(m[1]!);
    }
    const toastActionBlocks = appCss.match(/\.toast-action-btn[^{]*\{[^}]*\}/g) ?? [];
    assert.ok(toastActionBlocks.length >= 3, "app.css must define base, :hover, and :focus-visible rules for .toast-action-btn");
    const referencedVars: string[] = [];
    for (const block of toastActionBlocks) {
      for (const m of block.matchAll(/var\((--[a-z0-9-]+)/gi)) {
        referencedVars.push(m[1]!);
      }
    }
    assert.ok(referencedVars.length > 0, ".toast-action-btn must use design tokens");
    for (const token of referencedVars) {
      assert.equal(
        definedTokens.has(token),
        true,
        `Undefined CSS custom property ${token} referenced in .toast-action-btn (missing from tokens.css)`,
      );
    }
  });

  test("13. [P0 #355] Unrelated ui_state broadcasts & same-rev WS welcome never wipe local ephemeral overrides or spuriously lock armed launches; real remote mode changes still propagate", () => {
    const k1 = "host-a/hc:sync-diff-1";
    const k2 = "host-a/hc:sync-diff-2";
    const kArmed = "host-a/hc:sync-diff-armed";

    const a1Shell = makeAgent({ key: k1, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined, turn: 0 });
    const a1New = makeAgent({ key: k1, isShell: false, harness: "claude-code", programPid: 6101, sessionKey: "claude:new-6101", turn: 1 });
    const a2 = makeAgent({ key: k2, isShell: false, harness: "codex", programPid: 6102, sessionKey: "codex:6102", turn: 1 });
    const armedShell = makeAgent({ key: kArmed, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined, turn: 0 });
    const armedBooting = makeAgent({ key: kArmed, isShell: false, harness: "claude-code", programPid: 6103, sessionKey: undefined, turn: 0 });
    const armedReady = makeAgent({ key: kArmed, isShell: false, harness: "claude-code", programPid: 6103, sessionKey: "claude:ready-6103", turn: 1 });

    liveStore.set({
      hasSnapshot: true,
      agents: { "host-a": [a1Shell, a2, armedShell] },
      spaces: {},
    });
    openAgentTab(k1, "term");
    openAgentTab(k2, "chat");
    openAgentTab(kArmed, "term");
    const t1 = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === k1)!;
    const l1 = tabLeaves(t1)[0]!;
    const t2 = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === k2)!;
    const l2 = tabLeaves(t2)[0]!;

    // Seed initial authoritative synced state (rev 10): k1="terminal", k2="chat", kArmed="terminal"
    applyRemoteUiState(
      {
        version: 1,
        rev: 10,
        agentViewModes: { [k1]: "terminal", [k2]: "chat", [kArmed]: "terminal" },
        updatedAt: 10_000,
      },
      { selfDeviceId: "mac-local" },
    );
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
      onlyKeys: consumeRemoteChangedAgentModeKeys(),
    });

    // (a) k1: bare shell -> new PID 6101 -> local one-shot switch_to_chat
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(a1Shell)).action, "none");
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [a1New, a2, armedShell] }, spaces: {} });
    const dec1 = autoChatSwitchController.evaluate(foregroundInput(a1New));
    assert.equal(dec1.action, "switch_to_chat");
    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(k1, "chat");
      setPaneAgentMode(t1.id, l1.id, "chat");
    });

    // (b) k2: local defer_to_term against synced agentViewModes[k2] === "chat"
    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(k2, "term");
      setPaneAgentMode(t2.id, l2.id, "term");
    });

    // (c) kArmed: bare shell -> booting (armedFromBareShell === true, waiting for sessionKey)
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(armedShell)).action, "none");
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [a1New, a2, armedBooting] }, spaces: {} });
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(armedBooting)).action, "none");
    assert.equal(autoChatSwitchController.getState(kArmed)?.armedFromBareShell, true);
    assert.equal(autoChatSwitchController.getState(kArmed)?.manualTermLock, null);

    // Unrelated lastFocus broadcast (rev 11): agentViewModes unchanged for k1, k2, kArmed!
    applyRemoteUiState(
      {
        version: 1,
        rev: 11,
        agentViewModes: { [k1]: "terminal", [k2]: "chat", [kArmed]: "terminal" },
        lastFocus: { workbenchMode: "work", selectedAgentKey: "host-a/hc:some-other", updatedAt: 11_000, sourceDeviceId: "phone-1" },
        updatedAt: 11_000,
      },
      { selfDeviceId: "mac-local" },
    );
    assert.deepEqual(syncedUiStateStore.get().remoteChangedAgentModeKeys, []);
    // Simulate DesktopShell effect (and even direct call with onlyKeys)
    assert.equal(
      applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
        onlyKeys: syncedUiStateStore.get().remoteChangedAgentModeKeys,
      }),
      false,
    );

    // Same-rev WS reconnect welcome (rev 11 again)
    applyRemoteUiState(
      {
        version: 1,
        rev: 11,
        agentViewModes: { [k1]: "terminal", [k2]: "chat", [kArmed]: "terminal" },
        updatedAt: 11_000,
      },
      { selfDeviceId: "mac-local" },
    );
    assert.deepEqual(syncedUiStateStore.get().remoteChangedAgentModeKeys, []);

    // Verify (a): k1 stays "chat", ephemeral intact, NO spurious manualTermLock
    assert.equal(getLocalEphemeralAgentViewMode(k1), "chat");
    assert.equal(resolveSyncedAgentPaneMode(k1, true, getPaneMode(t1.id, l1.id), "term"), "chat");
    assert.equal(autoChatSwitchController.getState(k1)?.manualTermLock, null);

    // Verify (b): k2 stays "term", ephemeral intact
    assert.equal(getLocalEphemeralAgentViewMode(k2), "term");
    assert.equal(resolveSyncedAgentPaneMode(k2, true, getPaneMode(t2.id, l2.id), "term"), "term");

    // Verify (c): kArmed was NOT spuriously locked and still fires one-shot "chat" once ready!
    assert.equal(autoChatSwitchController.getState(kArmed)?.manualTermLock, null);
    assert.equal(autoChatSwitchController.getState(kArmed)?.armedFromBareShell, true);
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [a1New, a2, armedReady] }, spaces: {} });
    const decArmed = autoChatSwitchController.evaluate(foregroundInput(armedReady));
    assert.equal(decArmed.action, "switch_to_chat");

    // Verify (d): genuine remote mode change on k1 ("terminal" -> "chat") and k2 ("chat" -> "terminal") clears ephemeral and propagates!
    applyRemoteUiState(
      {
        version: 1,
        rev: 12,
        agentViewModes: { [k1]: "chat", [k2]: "terminal", [kArmed]: "terminal" },
        updatedAt: 12_000,
      },
      { selfDeviceId: "mac-local" },
    );
    assert.deepEqual(
      [...syncedUiStateStore.get().remoteChangedAgentModeKeys].sort(),
      [k1, k2].sort(),
      "Only keys whose agentViewModes value genuinely changed should be reported",
    );
    assert.equal(getLocalEphemeralAgentViewMode(k1), undefined);
    assert.equal(getLocalEphemeralAgentViewMode(k2), undefined);
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
      onlyKeys: consumeRemoteChangedAgentModeKeys(),
    });
    assert.equal(resolveSyncedAgentPaneMode(k1, true, getPaneMode(t1.id, l1.id), "term"), "chat");
    assert.equal(resolveSyncedAgentPaneMode(k2, true, getPaneMode(t2.id, l2.id), "term"), "term");
    assert.equal(autoChatSwitchController.getState(k2)?.manualTermLock?.programPid, 6102);

    // And a subsequent genuine remote flip on k1 ("chat" -> "terminal") switches k1 back to term and locks it!
    withoutOutboundUiStateSync(() => {
      setLocalEphemeralAgentViewMode(k1, "chat");
    });
    applyRemoteUiState(
      {
        version: 1,
        rev: 13,
        agentViewModes: { [k1]: "terminal", [k2]: "terminal", [kArmed]: "terminal" },
        updatedAt: 13_000,
      },
      { selfDeviceId: "mac-local" },
    );
    assert.deepEqual(syncedUiStateStore.get().remoteChangedAgentModeKeys, [k1]);
    assert.equal(getLocalEphemeralAgentViewMode(k1), undefined);
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, {
      onlyKeys: consumeRemoteChangedAgentModeKeys(),
    });
    assert.equal(getPaneMode(t1.id, l1.id), "term");
    assert.equal(resolveSyncedAgentPaneMode(k1, true, getPaneMode(t1.id, l1.id), "term"), "term");
    assert.equal(autoChatSwitchController.getState(k1)?.manualTermLock?.programPid, 6101);
  });

  test("14. [P0 #357] React 19 batched rapid ui_state frames accumulate changed keys without dropping, drain atomically, and prune on local override", () => {
    const kRace = "host-a/hc:batch-race-1";
    const kLocal = "host-a/hc:batch-race-local";
    const bareRace = makeAgent({ key: kRace, isShell: true, harness: "zsh", programPid: undefined, sessionKey: undefined, turn: 0 });
    const bootRace = makeAgent({ key: kRace, isShell: false, harness: "claude-code", programPid: 6401, sessionKey: undefined, turn: 0 });
    const readyRace = makeAgent({ key: kRace, isShell: false, harness: "claude-code", programPid: 6401, sessionKey: "claude:race-6401", turn: 1 });
    const localAgent = makeAgent({ key: kLocal, isShell: false, harness: "codex", programPid: 6402, sessionKey: "codex:6402", turn: 1 });

    liveStore.set({
      hasSnapshot: true,
      agents: { "host-a": [bareRace, localAgent] },
      spaces: {},
    });
    openAgentTab(kRace, "term");
    openAgentTab(kLocal, "chat");

    // Seed initial synced state (rev 13): kRace="chat", kLocal="chat"
    applyRemoteUiState(
      {
        version: 1,
        rev: 13,
        agentViewModes: { [kRace]: "chat", [kLocal]: "chat" },
        updatedAt: 13_000,
      },
      { selfDeviceId: "mac-local" },
    );
    consumeRemoteChangedAgentModeKeys();

    // Arm kRace from bare shell -> booting
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(bareRace)).action, "none");
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [bootRace, localAgent] }, spaces: {} });
    assert.equal(autoChatSwitchController.evaluate(foregroundInput(bootRace)).action, "none");
    assert.equal(autoChatSwitchController.getState(kRace)?.armedFromBareShell, true);

    // Back-to-back batched remote frames BEFORE React 19 useEffect runs:
    // rev 14 flips kRace -> "terminal" and kLocal -> "terminal"
    applyRemoteUiState(
      {
        version: 1,
        rev: 14,
        agentViewModes: { [kRace]: "terminal", [kLocal]: "terminal" },
        updatedAt: 14_000,
      },
      { selfDeviceId: "mac-local" },
    );
    // rev 15 arrives immediately after with ONLY lastFocus changed (agentViewModes identical)
    applyRemoteUiState(
      {
        version: 1,
        rev: 15,
        agentViewModes: { [kRace]: "terminal", [kLocal]: "terminal" },
        lastFocus: { workbenchMode: "work", selectedAgentKey: "host-a/hc:other", updatedAt: 15_000, sourceDeviceId: "phone-2" },
        updatedAt: 15_000,
      },
      { selfDeviceId: "mac-local" },
    );

    // User manually toggles kLocal before effect flushes -> kLocal must be pruned from pending remote queue!
    recordLocalAgentViewMode(kLocal, "chat");

    const seqBeforeConsume = syncedUiStateStore.get().remoteHydrationSeq;
    const drained = consumeRemoteChangedAgentModeKeys();
    assert.deepEqual(drained, [kRace], "kRace must survive rev 15 batching while locally overridden kLocal is pruned");
    assert.equal(
      syncedUiStateStore.get().remoteHydrationSeq,
      seqBeforeConsume,
      "consumeRemoteChangedAgentModeKeys must NOT bump remoteHydrationSeq",
    );
    // Second drain must be empty
    assert.deepEqual(consumeRemoteChangedAgentModeKeys(), []);

    // Apply drained keys -> kRace receives manualTermLock and never hijacks when ready!
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, { onlyKeys: drained });
    assert.equal(autoChatSwitchController.getState(kRace)?.manualTermLock?.programPid, 6401);
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [readyRace, localAgent] }, spaces: {} });
    assert.equal(
      autoChatSwitchController.evaluate(foregroundInput(readyRace)).action,
      "none",
      "kRace locked by batched rev 14 must NOT auto-switch when ready",
    );
  });

  test("15. P0 regression: undefined/disconnected targetAgent fails closed (canUseChatUi(undefined) === false) and shortcut never switches it into ChatUI", () => {
    const missingKey = "host-a/hc:missing-pane";
    // Even if historical synced state once recorded "chat", a missing/unloaded agent must fail closed to "term"
    applyRemoteUiState(
      {
        version: 1,
        rev: 20,
        agentViewModes: { [missingKey]: "chat" },
        updatedAt: 20_000,
      },
      { selfDeviceId: "mac-local" },
    );

    assert.equal(canUseChatUi(undefined), false, "canUseChatUi(undefined) must return false");
    const canChat = canUseChatUi(undefined);
    const cur = resolveSyncedAgentPaneMode(missingKey, canChat, "term", "term");
    assert.equal(cur, "term", "missing targetAgent must resolve to term even if remote history says chat");
    const next = cur === "chat" ? "term" : "chat";
    assert.equal(next === "chat" && !canUseChatUi(undefined), true, "shortcut must refuse toggling missing pane into chat");

    const desktopShellSrc = readFileSync(resolve(import.meta.dirname, "../src/shell/DesktopShell.tsx"), "utf8");
    const fnIdx = desktopShellSrc.indexOf("function toggleFocusedAgentMode()");
    assert.notEqual(fnIdx, -1, "DesktopShell.tsx must define toggleFocusedAgentMode");
    const fnSlice = desktopShellSrc.slice(fnIdx, fnIdx + 700);
    assert.match(fnSlice, /const\s+canChat\s*=\s*canUseChatUi\(targetAgent\)/);
    assert.match(fnSlice, /if\s*\(next === "chat" && !canUseChatUi\(targetAgent\)\)\s*return;/);
    assert.doesNotMatch(fnSlice, /targetAgent\s*\?\s*canUseChatUi\(targetAgent\)\s*:\s*true/);
  });
});
