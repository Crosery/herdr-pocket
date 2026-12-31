import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  openAgentTab,
  openAiBrowserTab,
  openDiffTab,
  openFileTab,
  openNativeBrowserSpaceTab,
  openPortalTab,
  openTasksPage,
  openTasksTab,
  returnFromTasksPage,
  setActiveTab,
  setSelectedSpace,
  setWorkbenchMode,
  shellStore,
  splitTabPane,
  tabLeaves,
  tabRootNode,
  toggleTasksPage,
  type ShellTab,
} from "../src/shell/shellStore.ts";
import {
  getTasksReturnMode,
  hasStandaloneTasksHost,
  reconcileMobileTabAndWorkbenchMode,
  registerStandaloneTasksHost,
  resetStandaloneTasksNavForTest,
  resolveTasksFocusTarget,
  resolveTasksReturnLabel,
  selectIncompleteTasksCount,
  setPendingTasksFocusId,
  stripLegacyTasksTabs,
  tasksPageStore,
} from "../src/shell/standaloneTasksNav.ts";
import {
  canMarkAgentSeenWhenActive,
  shouldShowWorkbenchToolboxDrawer,
} from "../src/lib/agentSeenOptimistic.ts";
import { visibleAgentKeys } from "../src/lib/agentAlertContext.ts";
import {
  MAC_SHORTCUTS,
  NON_MAC_SHORTCUTS,
  matchShortcut,
} from "../src/shell/shortcuts.ts";
import {
  hydrateWorkspaceState,
  resetWorkspacePersistForTest,
  WORKSPACE_STATE_KEY,
} from "../src/lib/workspacePersist.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const HOST = "host-demo";
const AGENT_A = `${HOST}/hc:alpha`;
const AGENT_B = `${HOST}/hc:beta`;
const SPACE_A = `${HOST}\u0000workspace-a`;
const SPACE_B = `${HOST}\u0000workspace-b`;

function resetShell(): void {
  resetStandaloneTasksNavForTest();
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peek: null,
    settings: null,
    settingsSubTab: null,
    workbenchMode: "work",
    returnToAssistantFromAgent: null,
  });
}

function makeKeyEvent(opts: {
  key: string;
  code?: string;
  isMac: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}): KeyboardEvent {
  return {
    key: opts.key,
    code: opts.code ?? `Key${opts.key.toUpperCase()}`,
    metaKey: opts.isMac,
    ctrlKey: !opts.isMac,
    shiftKey: Boolean(opts.shiftKey),
    altKey: Boolean(opts.altKey),
    isComposing: false,
    keyCode: 0,
  } as unknown as KeyboardEvent;
}

describe("B32 Standalone Top-Level Tasks Page — State, Migration & Guardrails", () => {
  beforeEach(resetShell);
  afterEach(resetShell);

  test("openTasksPage switches to standalone top-level tasks mode with ZERO workbench tab pollution and preserves prior context", () => {
    openAgentTab(AGENT_A, "chat");
    openAgentTab(AGENT_B, "term");
    const tabsBefore = shellStore.get().tabs.map((t) => t.id);
    const activeBefore = shellStore.get().active;
    assert.equal(tabsBefore.length, 2);

    openTasksPage();
    const afterOpen = shellStore.get();
    assert.equal(afterOpen.workbenchMode, "tasks");
    assert.deepEqual(
      afterOpen.tabs.map((t) => t.id),
      tabsBefore,
      "opening standalone Tasks page MUST NOT add any tab to workbench tab strip",
    );
    assert.equal(afterOpen.tabs.some((t) => t.kind === "tasks"), false);
    assert.equal(afterOpen.active, activeBefore, "prior active tab must stay intact for 1-click return");
    assert.equal(getTasksReturnMode(), "work");
    assert.equal(resolveTasksReturnLabel(getTasksReturnMode()), "返回工作台");

    returnFromTasksPage();
    assert.equal(shellStore.get().workbenchMode, "work");
    assert.equal(shellStore.get().active, activeBefore);
    assert.deepEqual(shellStore.get().tabs.map((t) => t.id), tabsBefore);
  });

  test("bidirectional return remembers Assistant vs Work accurately and repeated opens do not clobber returnMode", () => {
    openAgentTab(AGENT_A, "chat");
    setWorkbenchMode("assistant");
    assert.equal(shellStore.get().workbenchMode, "assistant");

    openTasksPage({ taskId: "task-alpha" });
    assert.equal(shellStore.get().workbenchMode, "tasks");
    assert.equal(getTasksReturnMode(), "assistant");
    assert.equal(resolveTasksReturnLabel(getTasksReturnMode()), "返回助理");
    assert.equal(tasksPageStore.get().focusTaskId, "task-alpha");

    // Repeated call while already on Tasks preserves remembered "assistant" destination.
    openTasksPage({ taskId: "task-beta" });
    assert.equal(getTasksReturnMode(), "assistant");
    assert.equal(tasksPageStore.get().focusTaskId, "task-beta");

    toggleTasksPage();
    assert.equal(shellStore.get().workbenchMode, "assistant");

    // Entering from Work and toggling returns cleanly to Work.
    setWorkbenchMode("work");
    toggleTasksPage();
    assert.equal(shellStore.get().workbenchMode, "tasks");
    assert.equal(getTasksReturnMode(), "work");
    toggleTasksPage();
    assert.equal(shellStore.get().workbenchMode, "work");
  });

  test("selecting a space, opening an agent, or focusing a tab from Tasks immediately returns to Work mode", () => {
    openAgentTab(AGENT_A, "chat");
    const tabAId = shellStore.get().active!;

    openTasksPage();
    assert.equal(shellStore.get().workbenchMode, "tasks");
    setSelectedSpace(SPACE_A, () => undefined, {});
    assert.equal(shellStore.get().workbenchMode, "work");

    openTasksPage();
    assert.equal(shellStore.get().workbenchMode, "tasks");
    openAgentTab(AGENT_B, "chat");
    assert.equal(shellStore.get().workbenchMode, "work");

    openTasksPage();
    assert.equal(shellStore.get().workbenchMode, "tasks");
    setActiveTab(tabAId);
    assert.equal(shellStore.get().workbenchMode, "work");
    assert.equal(shellStore.get().active, tabAId);

    openTasksPage();
    openFileTab(AGENT_A, "README.md", "README.md");
    assert.equal(shellStore.get().workbenchMode, "work");
  });

  test("opening diff, portal, AI browser, or native browser space tabs from Tasks exits to Work (while focus:false stays on Tasks)", () => {
    openAgentTab(AGENT_A, "chat");

    // 1. openDiffTab (create + focus existing)
    openTasksPage();
    openDiffTab({ deviceId: HOST, agentKey: AGENT_A, cwd: "/workspace/demo", path: "src/app.ts", staged: false });
    assert.equal(shellStore.get().workbenchMode, "work", "openDiffTab create must switch back to work");
    openTasksPage();
    openDiffTab({ deviceId: HOST, agentKey: AGENT_A, cwd: "/workspace/demo", path: "src/app.ts", staged: false });
    assert.equal(shellStore.get().workbenchMode, "work", "openDiffTab focus existing must switch back to work");

    // 2. openPortalTab (focus:false stays on tasks; default focus create + hit switches to work)
    openTasksPage();
    openPortalTab(HOST, AGENT_A, "预览", { focus: false });
    assert.equal(shellStore.get().workbenchMode, "tasks", "silent background portal must not yank off tasks");
    openPortalTab(HOST, AGENT_A, "预览更新", { focus: false });
    assert.equal(shellStore.get().workbenchMode, "tasks", "silent background portal update must not yank off tasks");
    openPortalTab(HOST, AGENT_A, "预览聚焦");
    assert.equal(shellStore.get().workbenchMode, "work", "openPortalTab focus existing must switch back to work");
    openTasksPage();
    openPortalTab(HOST, AGENT_B, "新预览");
    assert.equal(shellStore.get().workbenchMode, "work", "openPortalTab create must switch back to work");

    // 3. openAiBrowserTab (focus:false stays; create, hit, splitBesideActive new + existing switch to work)
    openTasksPage();
    openAiBrowserTab(HOST, "ai-sp-bg", "后台浏览器", { focus: false });
    assert.equal(shellStore.get().workbenchMode, "tasks", "silent background AI browser must not yank off tasks");
    openAiBrowserTab(HOST, "ai-sp-bg", "聚焦后台浏览器");
    assert.equal(shellStore.get().workbenchMode, "work", "openAiBrowserTab focus existing must switch back to work");
    openTasksPage();
    openAiBrowserTab(HOST, "ai-sp-1", "AI 空间 1");
    assert.equal(shellStore.get().workbenchMode, "work", "openAiBrowserTab create must switch back to work");
    openTasksPage();
    openAiBrowserTab(HOST, "ai-sp-2", "AI 分屏空间", { splitBesideActive: true });
    assert.equal(shellStore.get().workbenchMode, "work", "openAiBrowserTab splitBesideActive new must switch back to work");
    openTasksPage();
    openAiBrowserTab(HOST, "ai-sp-2", "AI 分屏空间聚焦", { splitBesideActive: true });
    assert.equal(shellStore.get().workbenchMode, "work", "openAiBrowserTab splitBesideActive existing must switch back to work");

    // 4. openNativeBrowserSpaceTab (create, hit, splitBesideActive new + existing switch to work)
    openTasksPage();
    openNativeBrowserSpaceTab("nat-sp-1", "https://pocket.example.com", "原生空间 1");
    assert.equal(shellStore.get().workbenchMode, "work", "openNativeBrowserSpaceTab create must switch back to work");
    openTasksPage();
    openNativeBrowserSpaceTab("nat-sp-1", "https://pocket.example.com/docs", "原生空间 1");
    assert.equal(shellStore.get().workbenchMode, "work", "openNativeBrowserSpaceTab focus existing must switch back to work");
    openTasksPage();
    openNativeBrowserSpaceTab("nat-sp-2", "https://pocket.example.com/split", "原生分屏", { splitBesideActive: true });
    assert.equal(shellStore.get().workbenchMode, "work", "openNativeBrowserSpaceTab splitBesideActive new must switch back to work");
    openTasksPage();
    openNativeBrowserSpaceTab("nat-sp-2", "https://pocket.example.com/split", "原生分屏聚焦", { splitBesideActive: true });
    assert.equal(shellStore.get().workbenchMode, "work", "openNativeBrowserSpaceTab splitBesideActive existing must switch back to work");
  });

  test("reconcileMobileTabAndWorkbenchMode avoids narrow ping-pong and preserves returnMode on external tasks transitions", () => {
    // External openTasksPage({ returnMode: "assistant" }) while narrow tab is "settings" or "agents" -> advance tab ONLY.
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "settings",
        tab: "settings",
        prevWorkbenchMode: "work",
        workbenchMode: "tasks",
      }),
      { kind: "set_tab", tab: "tasks" },
    );
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "agents",
        tab: "agents",
        prevWorkbenchMode: "work",
        workbenchMode: "tasks",
      }),
      { kind: "set_tab", tab: "tasks" },
    );
    // Once tab reaches "tasks", reconciler settles to no-op.
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "settings",
        tab: "tasks",
        prevWorkbenchMode: "tasks",
        workbenchMode: "tasks",
      }),
      { kind: "none" },
    );
    // External return from tasks -> assistant or work advances tab cleanly.
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "tasks",
        tab: "tasks",
        prevWorkbenchMode: "tasks",
        workbenchMode: "assistant",
      }),
      { kind: "set_tab", tab: "assistant" },
    );
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "tasks",
        tab: "tasks",
        prevWorkbenchMode: "tasks",
        workbenchMode: "work",
      }),
      { kind: "set_tab", tab: "agents" },
    );
    // Local tab change updates workbenchMode cleanly.
    assert.deepEqual(
      reconcileMobileTabAndWorkbenchMode({
        prevTab: "agents",
        tab: "assistant",
        prevWorkbenchMode: "work",
        workbenchMode: "work",
      }),
      { kind: "set_workbench_mode", mode: "assistant" },
    );
  });

  test("mounted standalone host routes legacy openTasksTab() into standalone page with 0 tabs created", () => {
    openAgentTab(AGENT_A, "chat");
    const countBefore = shellStore.get().tabs.length;
    assert.equal(hasStandaloneTasksHost(), false);

    const release = registerStandaloneTasksHost();
    try {
      assert.equal(hasStandaloneTasksHost(), true);
      openTasksTab("task-from-notice");
      assert.equal(shellStore.get().workbenchMode, "tasks");
      assert.equal(shellStore.get().tabs.length, countBefore, "legacy openTasksTab must add 0 tabs when host mounted");
      assert.equal(shellStore.get().tabs.some((t) => t.kind === "tasks"), false);
      assert.equal(tasksPageStore.get().focusTaskId, "task-from-notice");
    } finally {
      release();
    }
    assert.equal(hasStandaloneTasksHost(), false);
  });

  test("stripLegacyTasksTabs removes standalone tasks tabs and prunes tasks leaves from mixed splits without losing siblings", () => {
    openAgentTab(AGENT_A, "chat");
    const mixedId = shellStore.get().active!;
    splitTabPane(mixedId, null, "right", { kind: "tasks", title: "任务", globalPinned: true });
    const mixedTab = shellStore.get().tabs.find((t) => t.id === mixedId)!;
    assert.equal(tabLeaves(mixedTab).length, 2);

    const legacyStandalone: ShellTab = { id: "tasks:calendar-board", kind: "tasks", title: "任务", globalPinned: true };
    const pureAgent: ShellTab = { id: `a:${AGENT_B}`, kind: "agent", agentKey: AGENT_B, mode: "chat" };

    const { tabs: cleaned, removedIds, changed } = stripLegacyTasksTabs(
      [legacyStandalone, mixedTab, pureAgent],
      {
        root: tabRootNode,
        apply: (tab, root) => {
          const remaining = tabLeaves({ ...tab, split: { root, focusedPaneId: "" } });
          if (remaining.length === 1 && remaining[0]!.content.kind === "agent") {
            return { id: tab.id, kind: "agent", agentKey: remaining[0]!.content.agentKey, mode: remaining[0]!.content.mode };
          }
          return { ...tab, split: { root, focusedPaneId: remaining[0]!.id } };
        },
      },
    );

    assert.equal(changed, true);
    assert.equal(removedIds.has("tasks:calendar-board"), true);
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned.some((t) => t.kind === "tasks"), false);
    assert.equal(cleaned.flatMap(tabLeaves).some((l) => l.content.kind === "tasks"), false);
    assert.deepEqual(
      cleaned.map((t) => (t.kind === "agent" ? t.agentKey : null)),
      [AGENT_A, AGENT_B],
    );
  });

  test("hydrateWorkspaceState gracefully strips persisted legacy tasks tabs and repairs activeTabId & space maps", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    });
    try {
      // Case 1: Legacy tasks tab was active alongside a real agent tab -> tasks tab stripped, active repairs to agent tab.
      resetWorkspacePersistForTest();
      storage.set(
        WORKSPACE_STATE_KEY,
        JSON.stringify({
          shellState: {
            tabs: [
              { id: "tasks:calendar-board", kind: "tasks", title: "任务", globalPinned: true },
              { id: `a:${AGENT_A}`, kind: "agent", agentKey: AGENT_A, mode: "chat" },
            ],
            active: "tasks:calendar-board",
            activeBySpace: { __all__: "tasks:calendar-board", [SPACE_B]: "tasks:calendar-board" },
            navHistoryBySpace: { __all__: ["tasks:calendar-board", `a:${AGENT_A}`] },
          },
        }),
      );
      await hydrateWorkspaceState();
      const s1 = shellStore.get();
      assert.equal(s1.tabs.length, 1);
      assert.equal(s1.tabs[0]!.id, `a:${AGENT_A}`);
      assert.equal(s1.active, `a:${AGENT_A}`, "orphan active tasks tab must repair to surviving tab");
      assert.notEqual(s1.activeBySpace.__all__, "tasks:calendar-board");
      assert.equal(s1.navHistoryBySpace?.__all__?.includes("tasks:calendar-board"), false);

      // Case 2: Legacy tasks tab was the ONLY persisted tab -> cleanly empties to [] / null without crashing.
      resetShell();
      resetWorkspacePersistForTest();
      storage.set(
        WORKSPACE_STATE_KEY,
        JSON.stringify({
          shellState: {
            tabs: [{ id: "tasks:calendar-board", kind: "tasks", title: "任务", globalPinned: true }],
            active: "tasks:calendar-board",
          },
        }),
      );
      await hydrateWorkspaceState();
      const s2 = shellStore.get();
      assert.deepEqual(s2.tabs, []);
      assert.equal(s2.active, null);
    } finally {
      resetWorkspacePersistForTest();
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("visibility, shortcut, badge counter, and focus-target helpers cover standalone tasks mode cleanly", () => {
    assert.equal(
      canMarkAgentSeenWhenActive({
        visible: true,
        workbenchMode: "tasks",
        overlayOpenCount: 0,
        settingsOpen: false,
        paletteOpen: false,
        winFocused: true,
      }),
      false,
      "hidden workbench underneath standalone Tasks page must NOT mark background agents seen",
    );
    assert.equal(shouldShowWorkbenchToolboxDrawer({ toolboxOpen: true, workbenchMode: "tasks" }), false);

    openAgentTab(AGENT_A, "chat");
    openTasksPage();
    const visible = visibleAgentKeys(shellStore.get(), new Map(), {});
    assert.equal(visible?.size, 0, "no background agent should count as visible while Tasks stage is shown");

    assert.equal(
      matchShortcut(makeKeyEvent({ key: "k", shiftKey: true, isMac: true }), true, MAC_SHORTCUTS),
      "openTasks",
    );
    assert.equal(
      matchShortcut(makeKeyEvent({ key: "k", shiftKey: true, isMac: false }), false, NON_MAC_SHORTCUTS),
      "openTasks",
    );

    const sampleTasks = [
      { id: "t-1", dateKey: "2026-12-31", status: "todo" },
      { id: "t-2", dateKey: "backlog", status: "doing" },
      { id: "t-3", dateKey: "2026-12-31", status: "done" },
    ];
    assert.equal(selectIncompleteTasksCount({ tasks: sampleTasks }), 2);
    assert.deepEqual(resolveTasksFocusTarget(sampleTasks, "t-2"), {
      task: sampleTasks[1],
      isBacklog: true,
      isDone: false,
      targetDateKey: null,
    });
    assert.deepEqual(resolveTasksFocusTarget(sampleTasks, "t-3"), {
      task: sampleTasks[2],
      isBacklog: false,
      isDone: true,
      targetDateKey: "2026-12-31",
    });

    setPendingTasksFocusId("t-1");
    assert.equal(tasksPageStore.get().focusTaskId, "t-1");
  });
});

describe("B32 Standalone Top-Level Tasks Page — Real Headless Chromium E2E (Light/Dark, Wide/Narrow, H5)", () => {
  test("Desktop standalone Tasks page: 0 tab creation, 0 clipping, 0 occlusion, bidirectional return & scroll preservation", async (t) => {
    const entry = `
      import React, { useLayoutEffect, useRef } from "react";
      import { createRoot } from "react-dom/client";
      import * as Tooltip from "@radix-ui/react-tooltip";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/standalone-tasks.css";
      import "/src/styles/task-board.css";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { ShellSidebar } from "/src/shell/ShellSidebar.tsx";
      import { StandaloneTasksStage } from "/src/components/StandaloneTasksStage.tsx";
      import {
        openAgentTab,
        openTasksPage,
        openTasksTab,
        setWorkbenchMode,
        shellStore,
      } from "/src/shell/shellStore.ts";
      import {
        registerStandaloneTasksHost,
        resetStandaloneTasksNavForTest,
      } from "/src/shell/standaloneTasksNav.ts";
      import { liveStore, settingsStore } from "/src/lib/store.ts";
      import { formatDateKey, taskBoardStore } from "/src/lib/taskBoardStore.ts";

      const today = formatDateKey(new Date());
      const HOST_ID = "host-local";
      const AGENT_1 = {
        key: HOST_ID + "/hc:a1",
        deviceId: HOST_ID,
        source: "hc",
        localId: "a1",
        harness: "codex",
        title: "核心前端会话",
        where: "pocket-app",
        cwd: "/workspace/demo",
        status: "idle",
        statusSince: Date.now() - 60_000,
        updatedAt: Date.now(),
      };
      const AGENT_2 = {
        key: HOST_ID + "/hc:a2",
        deviceId: HOST_ID,
        source: "hc",
        localId: "a2",
        harness: "claude",
        title: "后端接口联调",
        where: "pocket-api",
        cwd: "/workspace/api",
        status: "idle",
        statusSince: Date.now() - 30_000,
        updatedAt: Date.now(),
      };

      function seedAll() {
        resetStandaloneTasksNavForTest();
        settingsStore.set({
          ...settingsStore.get(),
          server: "demo://local",
          deviceId: "dev-test",
          theme: "light",
          sidebarWidth: 224,
        });
        liveStore.set({
          ...liveStore.get(),
          link: "online",
          devices: {
            [HOST_ID]: { id: HOST_ID, name: "演示主机", kind: "host", online: true, lastSeen: Date.now() },
          },
          spaces: {
            [HOST_ID]: [
              { id: "sp-1", name: "pocket-app", folder: "/workspace/demo", active: true },
              { id: "sp-2", name: "pocket-api", folder: "/workspace/api", active: false },
            ],
          },
          agents: { [HOST_ID]: [AGENT_1, AGENT_2] },
          rev: 1,
        });
        taskBoardStore.resetForTest({
          tasks: [
            {
              id: "task-today-1",
              title: "核对独立任务页交互",
              goal: "确认零标签污染和双向返回",
              dateKey: today,
              scheduledTime: "10:00",
              priority: "p0",
              status: "todo",
              executor: "human",
              source: "manual",
              createdAt: Date.now() - 10_000,
              updatedAt: Date.now() - 10_000,
            },
            {
              id: "task-focus-target",
              title: "联调发布检查清单",
              goal: "验证外部通知直达高亮",
              dateKey: today,
              scheduledTime: "15:00",
              priority: "p1",
              status: "doing",
              executor: "human",
              source: "assistant",
              createdAt: Date.now() - 5_000,
              updatedAt: Date.now() - 5_000,
            },
            {
              id: "task-done-1",
              title: "已完成归档条目",
              dateKey: today,
              priority: "p2",
              status: "done",
              executor: "human",
              source: "manual",
              createdAt: Date.now() - 20_000,
              updatedAt: Date.now() - 20_000,
            },
          ],
          feeds: [],
        });
        shellStore.set({
          tabs: [],
          active: null,
          selectedSpace: null,
          activeBySpace: {},
          navHistoryBySpace: {},
          peek: null,
          settings: null,
          settingsSubTab: null,
          workbenchMode: "work",
          returnToAssistantFromAgent: null,
        });
        openAgentTab(AGENT_1.key, "chat");
        openAgentTab(AGENT_2.key, "chat");
      }

      function Harness() {
        const workbenchMode = shellStore.use((s) => s.workbenchMode);
        const tabs = shellStore.use((s) => s.tabs);
        const active = shellStore.use((s) => s.active);
        const workScrollRef = useRef(null);
        useLayoutEffect(() => registerStandaloneTasksHost(), []);
        const collapsed = window.innerWidth < 860;
        return React.createElement(
          Tooltip.Provider,
          null,
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              "div",
              {
                className:
                  "v3" +
                  (collapsed ? " collapsed" : "") +
                  (workbenchMode === "assistant" ? " is-assistant-mode" : "") +
                  (workbenchMode === "tasks" ? " is-tasks-mode" : ""),
                style: {
                  width: "100vw",
                  height: "100vh",
                  "--v3-sidebar-effective": collapsed ? "48px" : "224px",
                },
              },
              React.createElement(ShellSidebar, {
                collapsed,
                canToggle: !collapsed,
                onToggle: () => {},
                onConnectRelay: () => {},
                onPairPhone: () => {},
                onNewAgent: () => {},
                onNewSpace: () => {},
                onNewTerminal: () => {},
              }),
              React.createElement(
                "div",
                { className: "v3-work" },
                workbenchMode === "assistant"
                  ? React.createElement(
                      "div",
                      { className: "v3-stage-surface", "data-testid": "mock-assistant-stage", style: { padding: 20 } },
                      React.createElement("h2", null, "助理独立页"),
                    )
                  : workbenchMode === "tasks"
                    ? React.createElement(
                        "div",
                        { className: "v3-stage-surface is-tasks-enter" },
                        React.createElement(StandaloneTasksStage, null),
                      )
                    : null,
                React.createElement(
                  "div",
                  {
                    className: "v3-stage-surface",
                    "data-testid": "mock-work-stage",
                    hidden: workbenchMode !== "work",
                    style: workbenchMode !== "work" ? { display: "none" } : undefined,
                  },
                  React.createElement(
                    "div",
                    {
                      className: "v3-tabs",
                      "data-testid": "workbench-tab-strip",
                      style: { display: "flex", alignItems: "center", gap: 6, padding: "0 10px" },
                    },
                    tabs.map((tab) =>
                      React.createElement(
                        "div",
                        {
                          key: tab.id,
                          "data-testid": "wb-tab",
                          "data-tab-kind": tab.kind,
                          "data-active": tab.id === active ? "true" : "false",
                        },
                        tab.kind === "agent" ? tab.agentKey : tab.id,
                      ),
                    ),
                  ),
                  React.createElement(
                    "div",
                    {
                      ref: workScrollRef,
                      "data-testid": "work-scroll-pane",
                      style: { flex: 1, overflowY: "auto", padding: 16 },
                    },
                    React.createElement("div", { style: { height: 1400 } }, "Active tab: " + (active || "none")),
                  ),
                ),
              ),
            ),
          ),
        );
      }

      const mount = document.getElementById("test");
      mount.style.height = "100vh";
      mount.style.width = "100vw";
      document.body.style.margin = "0";
      const root = createRoot(mount);
      window.__api = {
        seedAll,
        setTheme: (theme) => {
          document.documentElement.dataset.theme = theme;
          settingsStore.set({ ...settingsStore.get(), theme });
        },
        getState: () => {
          const s = shellStore.get();
          return {
            workbenchMode: s.workbenchMode,
            tabCount: s.tabs.length,
            tabKinds: s.tabs.map((t) => t.kind),
            active: s.active,
            taskCount: taskBoardStore.get().tasks.length,
          };
        },
        openViaLegacyTabApi: (taskId) => openTasksTab(taskId),
        openViaPageApi: (opts) => openTasksPage(opts),
        setMode: (m) => setWorkbenchMode(m),
      };
      window.run = () => {
        seedAll();
        root.render(React.createElement(Harness));
      };
    `;

    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/shell/ShellSidebar.tsx",
          "src/components/StandaloneTasksStage.tsx",
          "src/views/TaskBoardView.tsx",
        ],
      },
      async (page) => {
        t.after(() => {
          page.proc?.stdout?.destroy();
          page.proc?.stderr?.destroy();
        });
        await page.evalJson("window.run()");
        await page.waitFor(`Boolean(document.querySelector('[data-testid="sidebar-tasks-entry"]'))`);

        const matrix = [
          { theme: "light", width: 1280, height: 800 },
          { theme: "dark", width: 1280, height: 800 },
          { theme: "light", width: 760, height: 720 },
          { theme: "dark", width: 760, height: 720 },
        ] as const;

        for (const vp of matrix) {
          const label = `${vp.theme} ${vp.width}x${vp.height}`;
          await page.setViewport(vp.width, vp.height);
          await page.evalJson(`(() => { window.__api.seedAll(); window.__api.setTheme(${JSON.stringify(vp.theme)}); })()`);
          await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          // Set a non-zero scroll offset inside workbench pane before jumping to Tasks.
          await page.evalJson(`(() => {
            const pane = document.querySelector('[data-testid="work-scroll-pane"]');
            if (pane) pane.scrollTop = 340;
          })()`);

          const before = await page.evalJson<{
            workbenchMode: string;
            tabCount: number;
            tabKinds: string[];
            active: string;
            badgeText: string | null;
          }>(`(() => ({
            ...window.__api.getState(),
            badgeText: document.querySelector('[data-testid="sidebar-tasks-badge"]')?.textContent?.trim() ?? null,
          }))()`);
          assert.equal(before.workbenchMode, "work", label);
          assert.equal(before.tabCount, 2, `${label}: seeded 2 agent tabs`);
          if (vp.width >= 860) {
            assert.equal(before.badgeText, "2", `${label}: sidebar incomplete-tasks badge must show 2`);
          }

          // 1. Click sidebar 「任务」 -> opens standalone Tasks page with 0 new workbench tabs.
          await page.evalJson(`document.querySelector('[data-testid="sidebar-tasks-entry"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="standalone-tasks-stage"]')) && Boolean(document.querySelector('[data-testid="task-board-view"]'))`);
          await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          const onTasks = await page.evalJson<{
            workbenchMode: string;
            tabCount: number;
            tabKinds: string[];
            active: string;
            ariaCurrent: string | null;
            returnLabel: string;
            hasEmojiInChrome: boolean;
            clipViolations: string[];
            occlusionViolations: string[];
          }>(`(() => {
            const st = window.__api.getState();
            const entry = document.querySelector('[data-testid="sidebar-tasks-entry"]');
            const stage = document.querySelector('[data-testid="standalone-tasks-stage"]');
            const bar = stage?.querySelector('.v3-tasks-stage-bar');
            const returnBtn = document.querySelector('[data-testid="tasks-stage-return-btn"]');
            const emojiRe = /\\p{Extended_Pictographic}/u;
            const chromeText = (bar?.textContent || "") + " " + (entry?.textContent || "");
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const selectors = [
              '[data-testid="sidebar-tasks-entry"]',
              '[data-testid="tasks-stage-return-btn"]',
              '[data-testid="tasks-stage-alt-nav-btn"]',
              '[data-testid="task-board-view-focus"]',
              '[data-testid="task-board-view-month"]',
              '[data-testid="task-board-view-week"]',
              '[data-testid="task-board-view-agenda"]',
              '[data-testid="task-board-new-btn"]',
            ];
            const clipViolations = [];
            const occlusionViolations = [];
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (!(el instanceof HTMLElement)) {
                clipViolations.push("missing:" + sel);
                continue;
              }
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) {
                clipViolations.push("zero-box:" + sel);
                continue;
              }
              if (r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
                clipViolations.push(sel + ":" + JSON.stringify({ l: r.left, t: r.top, r: r.right, b: r.bottom, vw, vh }));
                continue;
              }
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== el && !el.contains(hit))) {
                occlusionViolations.push(sel + "->hit:" + (hit?.tagName || "null") + "." + (hit?.className || ""));
              }
            }
            return {
              ...st,
              ariaCurrent: entry?.getAttribute("aria-current") ?? null,
              returnLabel: (returnBtn?.textContent || "").trim(),
              hasEmojiInChrome: emojiRe.test(chromeText),
              clipViolations,
              occlusionViolations,
            };
          })()`);

          assert.equal(onTasks.workbenchMode, "tasks", label);
          assert.equal(onTasks.tabCount, 2, `${label}: workbench tab count must stay 2 (0 added)`);
          assert.equal(onTasks.tabKinds.includes("tasks"), false, `${label}: must never create a tasks tab`);
          assert.equal(onTasks.active, before.active, `${label}: prior active tab preserved`);
          assert.equal(onTasks.ariaCurrent, "page", `${label}: sidebar tasks entry must be aria-current="page"`);
          assert.equal(onTasks.returnLabel, "返回工作台", label);
          assert.equal(onTasks.hasEmojiInChrome, false, `${label}: zero emoji in chrome`);
          assert.deepEqual(onTasks.clipViolations, [], `${label}: zero clipping`);
          assert.deepEqual(onTasks.occlusionViolations, [], `${label}: zero occlusion`);

          // 2. Click 「返回工作台」 -> returns cleanly to Work and preserves scrollTop!
          await page.evalJson(`document.querySelector('[data-testid="tasks-stage-return-btn"]')?.click()`);
          await page.waitFor(`window.__api.getState().workbenchMode === "work"`);
          const restoredWork = await page.evalJson<{ active: string; scrollTop: number; tabCount: number }>(`(() => ({
            active: window.__api.getState().active,
            tabCount: window.__api.getState().tabCount,
            scrollTop: document.querySelector('[data-testid="work-scroll-pane"]')?.scrollTop ?? -1,
          }))()`);
          assert.equal(restoredWork.active, before.active, `${label}: exact prior active tab restored`);
          assert.equal(restoredWork.tabCount, 2, `${label}: tab count still 2`);
          assert.equal(restoredWork.scrollTop, 340, `${label}: workbench scrollTop preserved across round-trip`);

          // 3. Round-trip via Assistant -> Tasks -> 返回助理 -> Assistant!
          await page.evalJson(`document.querySelector('[data-testid="mode-switch-assistant"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="mock-assistant-stage"]'))`);
          await page.evalJson(`document.querySelector('[data-testid="sidebar-tasks-entry"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="standalone-tasks-stage"]'))`);
          const fromAsstLabel = await page.evalJson<string>(
            `(document.querySelector('[data-testid="tasks-stage-return-btn"]')?.textContent || "").trim()`,
          );
          assert.equal(fromAsstLabel, "返回助理", `${label}: return button reflects Assistant origin`);
          await page.evalJson(`document.querySelector('[data-testid="tasks-stage-return-btn"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="mock-assistant-stage"]'))`);

          // 4. On wide Light pass, also exercise real task create + focus-target highlight via legacy openTasksTab(taskId)
          if (vp.theme === "light" && vp.width === 1280) {
            await page.evalJson(`window.__api.openViaLegacyTabApi("task-focus-target")`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="task-detail-modal"]'))`);
            const focusAudit = await page.evalJson<{ tabCount: number; hasTargetTitle: boolean; hasTasksTab: boolean }>(`(() => {
              const st = window.__api.getState();
              const drawerText = document.querySelector('[data-testid="task-detail-modal"]')?.textContent || "";
              return {
                tabCount: st.tabCount,
                hasTasksTab: st.tabKinds.includes("tasks"),
                hasTargetTitle: drawerText.includes("联调发布检查清单"),
              };
            })()`);
            assert.equal(focusAudit.tabCount, 2, "legacy openTasksTab(taskId) must add 0 workbench tabs");
            assert.equal(focusAudit.hasTasksTab, false);
            assert.equal(focusAudit.hasTargetTitle, true, "task detail drawer must focus target task");

            // Close detail drawer, switch to Focus view & back to Month, and open New Task modal to create a task
            await page.evalJson(`document.querySelector('[data-testid="task-detail-close-btn"]')?.click()`);
            await page.evalJson(`document.querySelector('[data-testid="task-board-view-focus"]')?.click()`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="task-focus-view"]'))`);
            await page.evalJson(`document.querySelector('[data-testid="task-board-view-month"]')?.click()`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="task-board-new-btn"]'))`);
            await page.evalJson(`document.querySelector('[data-testid="task-board-new-btn"]')?.click()`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="task-create-title-input"]'))`);
            await page.evalJson(`(() => {
              const input = document.querySelector('[data-testid="task-create-title-input"]');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
              setter.call(input, "新创建独立页回归任务");
              input.dispatchEvent(new Event("input", { bubbles: true }));
              document.querySelector('[data-testid="task-create-submit-btn"]')?.click();
            })()`);
            await page.waitFor(`window.__api.getState().taskCount === 4`);
            const updatedBadge = await page.evalJson<string>(
              `(document.querySelector('[data-testid="sidebar-tasks-badge"]')?.textContent || "").trim()`,
            );
            assert.equal(updatedBadge, "3", "incomplete tasks badge must reactively increment to 3");
          }
        }
      },
    );
  });

  test("Mobile H5 narrow shell (390x844 Light & Dark): top-level Tasks tab + single-source narrow sync (0 ping-pong, preserves returnMode)", async (t) => {
    const entry = `
      import React, { useCallback, useEffect, useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import * as Tooltip from "@radix-ui/react-tooltip";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/mobile-parity.css";
      import "/src/styles/standalone-tasks.css";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { MobileAppShell } from "/src/mobile/MobileAppShell.tsx";
      import { liveStore, settingsStore } from "/src/lib/store.ts";
      import { formatDateKey, taskBoardStore } from "/src/lib/taskBoardStore.ts";
      import { openTasksPage, setWorkbenchMode, shellStore } from "/src/shell/shellStore.ts";
      import {
        getTasksReturnMode,
        reconcileMobileTabAndWorkbenchMode,
        resetStandaloneTasksNavForTest,
      } from "/src/shell/standaloneTasksNav.ts";

      function H5Harness() {
        const workbenchMode = shellStore.use((s) => s.workbenchMode);
        const [tab, setTab] = useState("settings");
        const [selectedAgentKey, setSelectedAgentKey] = useState(null);
        const handleTab = useCallback((next) => {
          setTab(next);
          setWorkbenchMode(next === "assistant" ? "assistant" : next === "tasks" ? "tasks" : "work", { sync: false });
        }, []);
        const prevNarrowSyncRef = useRef({ tab, workbenchMode });
        useEffect(() => {
          const prev = prevNarrowSyncRef.current;
          prevNarrowSyncRef.current = { tab, workbenchMode };
          const action = reconcileMobileTabAndWorkbenchMode({
            prevTab: prev.tab,
            tab,
            prevWorkbenchMode: prev.workbenchMode,
            workbenchMode,
          });
          if (action.kind === "set_tab") setTab(action.tab);
          else if (action.kind === "set_workbench_mode") setWorkbenchMode(action.mode, { sync: false });
        }, [tab, workbenchMode]);

        window.__h5SetTab = handleTab;
        window.__h5CurTab = tab;

        return React.createElement(
          Tooltip.Provider,
          null,
          React.createElement(
            ToastProvider,
            null,
            React.createElement(MobileAppShell, {
              tab,
              onTab: handleTab,
              selectedAgentKey,
              onSelectAgent: setSelectedAgentKey,
              workbenchAgent: null,
              onOpenWorkbench: () => {},
              onPairPhone: () => {},
              onConnectRelay: () => {},
              banner: null,
              overlays: null,
              fontSize: "14px",
            }),
          ),
        );
      }

      const mount = document.getElementById("test");
      mount.style.height = "100vh";
      mount.style.width = "100vw";
      document.body.style.margin = "0";
      const root = createRoot(mount);

      const modeHistory = [];
      let lastRecordedMode = shellStore.get().workbenchMode;
      shellStore.subscribe(() => {
        const cur = shellStore.get().workbenchMode;
        if (cur !== lastRecordedMode) {
          lastRecordedMode = cur;
          modeHistory.push(cur);
        }
      });

      window.__h5 = {
        setup: (theme) => {
          document.documentElement.dataset.theme = theme;
          resetStandaloneTasksNavForTest();
          settingsStore.set({
            ...settingsStore.get(),
            server: "demo://local",
            deviceId: "h5-test",
            theme,
            mobileUiV3: false,
          });
          liveStore.set({ ...liveStore.get(), link: "online", devices: {}, agents: {} });
          shellStore.set({ ...shellStore.get(), workbenchMode: "work", tabs: [], active: null });
          lastRecordedMode = "work";
          modeHistory.length = 0;
          taskBoardStore.resetForTest({
            tasks: [
              {
                id: "h5-task-1",
                title: "移动端独立任务验收",
                dateKey: formatDateKey(new Date()),
                priority: "p1",
                status: "todo",
                executor: "human",
                source: "manual",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ],
            feeds: [],
          });
          if (typeof window.__h5SetTab === "function") window.__h5SetTab("settings");
        },
        triggerExternalOpenFromAssistant: () => {
          modeHistory.length = 0;
          lastRecordedMode = shellStore.get().workbenchMode;
          openTasksPage({ taskId: "h5-task-1", returnMode: "assistant" });
        },
        readSyncAudit: () => ({
          modeHistory: [...modeHistory],
          workbenchMode: shellStore.get().workbenchMode,
          returnMode: getTasksReturnMode(),
          curTab: window.__h5CurTab,
        }),
      };
      window.run = () => {
        window.__h5.setup("light");
        root.render(React.createElement(H5Harness));
      };
    `;

    await runRendererProbe(
      t,
      {
        entry,
        entries: ["src/mobile/MobileAppShell.tsx", "src/mobile/MobileTasksPane.tsx"],
      },
      async (page) => {
        t.after(() => {
          page.proc?.stdout?.destroy();
          page.proc?.stderr?.destroy();
        });
        await page.setViewport(390, 844);
        await page.evalJson("window.run()");
        await page.waitFor(`Boolean(document.querySelector('[data-testid="mp-tab-tasks"]'))`);

        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.__h5.setup(${JSON.stringify(theme)})`);
          await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          // Regression for P1 #2: external openTasksPage({ taskId, returnMode: "assistant" }) while on "settings"
          // MUST NOT ping-pong workbenchMode ("tasks" -> "work" -> "tasks") or overwrite returnMode!
          await page.evalJson(`window.__h5.triggerExternalOpenFromAssistant()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="mobile-task-row-h5-task-1"]'))`);
          await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          const syncAudit = await page.evalJson<{
            modeHistory: string[];
            workbenchMode: string;
            returnMode: string;
            curTab: string;
            rowHighlighted: boolean;
            backAria: string | null;
          }>(`(() => {
            const base = window.__h5.readSyncAudit();
            const row = document.querySelector('[data-testid="mobile-task-row-h5-task-1"]');
            const backBtn = document.querySelector('[data-testid="mobile-tasks-back-btn"]');
            return {
              ...base,
              rowHighlighted: Boolean(row?.classList.contains("is-focus-highlight")),
              backAria: backBtn?.getAttribute("aria-label") ?? null,
            };
          })()`);

          assert.deepEqual(syncAudit.modeHistory, ["tasks"], `H5 ${theme}: zero workbenchMode ping-pong`);
          assert.equal(syncAudit.workbenchMode, "tasks", `H5 ${theme}: workbenchMode stays tasks`);
          assert.equal(syncAudit.returnMode, "assistant", `H5 ${theme}: explicit returnMode="assistant" preserved`);
          assert.equal(syncAudit.curTab, "tasks", `H5 ${theme}: narrow tab advanced to tasks`);
          assert.equal(syncAudit.rowHighlighted, true, `H5 ${theme}: target task highlighted`);
          assert.equal(syncAudit.backAria, "返回", `H5 ${theme}: generic back button label`);

          // Back button returns smoothly to prior narrow tab ("settings")
          await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-back-btn"]')?.click()`);
          await page.waitFor(`window.__h5.readSyncAudit().curTab === "settings"`);

          // Now tap top-level 「任务」 tab directly from Agents (0 clipping / 0 occlusion)
          await page.evalJson(`document.querySelector('[data-tour="mp-tab-agents"]')?.click()`);
          await page.evalJson(`document.querySelector('[data-testid="mp-tab-tasks"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="mobile-task-row-h5-task-1"]'))`);
          await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          const audit = await page.evalJson<{
            activeTasksTab: boolean;
            rowVisible: boolean;
            clipped: boolean;
            occluded: boolean;
            desktopTabCount: number;
          }>(`(() => {
            const btn = document.querySelector('[data-testid="mp-tab-tasks"]');
            const row = document.querySelector('[data-testid="mobile-task-row-h5-task-1"]');
            const br = btn?.getBoundingClientRect();
            const rr = row?.getBoundingClientRect();
            const hitBtn = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null;
            const clipped = !br || !rr || br.left < -0.5 || br.right > window.innerWidth + 0.5 || rr.right > window.innerWidth + 0.5;
            const occluded = !hitBtn || (hitBtn !== btn && !btn.contains(hitBtn));
            return {
              activeTasksTab: btn?.getAttribute("aria-current") === "page",
              rowVisible: Boolean(rr && rr.height > 20),
              clipped,
              occluded,
              desktopTabCount: document.querySelectorAll('[data-tab-kind="tasks"]').length,
            };
          })()`);

          assert.equal(audit.activeTasksTab, true, `H5 ${theme}: tasks tab active`);
          assert.equal(audit.rowVisible, true, `H5 ${theme}: mobile task row rendered`);
          assert.equal(audit.clipped, false, `H5 ${theme}: zero clipping`);
          assert.equal(audit.occluded, false, `H5 ${theme}: zero occlusion`);
          assert.equal(audit.desktopTabCount, 0, `H5 ${theme}: zero desktop tasks tabs`);
        }
      },
    );
  });
});
