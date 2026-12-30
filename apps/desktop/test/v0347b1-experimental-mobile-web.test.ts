/**
 * Regression & parity verification suite for v0.3.47-beta.1 Experimental H5 / HarmonyOS Mobile UI:
 * 1. 3-tab Experimental Mobile Tab Bar (`会话 | 助理 | 设置`), unified `需要你` badge calculation, auto-hide on detail.
 * 2. Experimental Sessions Hub Web triage (`需要你` pinned top, `QueuePill`, host strip, bot strip hidden when 0).
 * 3. Experimental Assistant Hub Web 1-line prioritized status, Multi-Bot Room contract (`{ roomId, name, memberBotIds, leadBotId, replyMode }`), zero raw `/v1/assistant/` in rendered UI.
 * 4. Experimental Settings Web exact 4 inset-grouped sections + top `默认会话视图` Hero, progressive disclosure, 1-tap rollback to Classic.
 * 5. `desktop/src/lib/store.ts` persists `defaultAgentMode` and defaults `mobileUiV3: true` with reversible Classic rollback.
 * 6. `mobile-v3.css` uses Pocket tokens exclusively (zero hardcoded `#3fb68b` / `#0169cc`, zero `:has()`), and all real rendered H5 components obey Pocket UI & brand hygiene.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_exp_mobile_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_exp_mobile_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", { "data-radix-overlay": "true", ...p }, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};",
      };
    }
    if (url.startsWith("virtual-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readCss = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

const memStorage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
  removeItem: (k: string) => { memStorage.delete(k); },
  clear: () => memStorage.clear(),
};
(globalThis as Record<string, unknown>).window = Object.assign(globalThis, {
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const storeMod = await import("../src/lib/store.ts");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { BOT_REPLY_MODE_OPTIONS, botCollaborationStore } = await import("../src/lib/botCollaborationClient.ts");
const { projectBotStore } = await import("../src/lib/projectBotClient.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const {
  computeWebNeedsYouBadge,
  EXPERIMENTAL_WEB_TABS,
  ExperimentalMobileTabBar,
} = await import("../src/mobile/ExperimentalMobileTabBar.tsx");
const { ExperimentalSessionsHubWeb, partitionWebSessions } = await import("../src/mobile/ExperimentalSessionsHubWeb.tsx");
const { MobileAgentsTab } = await import("../src/mobile/MobileAgentsTab.tsx");
const {
  ExperimentalAssistantHubWeb,
  resolveWebAssistantStatusLine,
} = await import("../src/mobile/ExperimentalAssistantHubWeb.tsx");
const {
  EXPERIMENTAL_WEB_SETTINGS_SECTIONS,
  ExperimentalSettingsWeb,
} = await import("../src/mobile/ExperimentalSettingsWeb.tsx");
const { MobileSettingsTab } = await import("../src/mobile/MobileSettingsTab.tsx");
const { MobileAppShell } = await import("../src/mobile/MobileAppShell.tsx");

function renderWithToast(node: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(ToastProvider, null, node));
}

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("v0.3.47-beta.1 Experimental H5 / HarmonyOS Mobile Web Parity", () => {
  test("1. settingsStore persists defaultAgentMode ('chat' | 'term') and defaults mobileUiV3 true with reversible Classic toggle", () => {
    assert.equal(storeMod.settingsStore.get().mobileUiV3, true, "mobileUiV3 must default true for minimal focused layout");
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "chat");

    storeMod.updateSettings({ defaultAgentMode: "term", mobileUiV3: true });
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "term");
    assert.equal(storeMod.settingsStore.get().mobileUiV3, true);
    const persisted = storeMod.parsePersistedPrefs(memStorage.get("herdr-pocket-client-prefs-v1"));
    assert.equal(persisted.defaultAgentMode, "term");
    assert.equal(persisted.mobileUiV3, true);

    storeMod.updateSettings({ defaultAgentMode: "chat", mobileUiV3: false });
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "chat");
    assert.equal(storeMod.settingsStore.get().mobileUiV3, false);
  });

  test("2. MobileAppShell renders 3-tab ExperimentalMobileTabBar, auto-hides on detail/workbench, and mounts Classic AssistantView synchronously outside Suspense", () => {
    assert.deepEqual(
      EXPERIMENTAL_WEB_TABS.map((t) => [t.id, t.label]),
      [
        ["agents", "会话"],
        ["assistant", "助理"],
        ["settings", "设置"],
      ],
      "3-tab experimental bar must expose exact 会话 | 助理 | 设置 tabs and exclude devices",
    );

    const h1 = makeDevice("h1", true, "Mac Studio");
    const hOffline = makeDevice("h2", false, "Offline Mac");
    const blockedAgent = makeAgent({
      key: "h1/1",
      deviceId: "h1",
      status: "blocked",
      title: "阻塞会话",
      interaction: { kind: "permission", source: "terminal", prompt: "需要确认" },
    });
    const offlineBlocked = makeAgent({
      key: "h2/1",
      deviceId: "h2",
      status: "blocked",
      title: "离线阻塞",
      interaction: { kind: "permission", source: "terminal", prompt: "离线确认" },
    });
    const shellBlocked = makeAgent({
      key: "h1/sh",
      deviceId: "h1",
      status: "blocked",
      isShell: true,
      title: "zsh",
      interaction: { kind: "permission", source: "terminal", prompt: "Shell 确认" },
    });
    const pendingItem: AssistantItem = {
      id: "asst-pending",
      role: "assistant",
      text: "需要确认执行",
      ts: 2_000,
      action: { id: "act-1", kind: "send", summary: "确认发送", state: "pending", createdAt: 2_000 } as never,
    };
    const overview: ProjectBotOverviewSnapshot = {
      generatedAt: 2_000,
      llmCalls: 0,
      activeProjectId: "b1",
      totalProjects: 1,
      totals: { needs_you: 2, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [],
    };
    assert.equal(
      computeWebNeedsYouBadge({
        agentsMap: { h1: [blockedAgent, shellBlocked], h2: [offlineBlocked] },
        devices: { h1, h2: hOffline },
        assistantItems: [pendingItem],
        projectOverview: overview,
      }),
      4,
      "needsYou badge must combine online non-shell blocked agents + pending actions + projectBot needs_you",
    );

    const tabBarHtml = renderWithToast(
      React.createElement(ExperimentalMobileTabBar, {
        activeTab: "agents",
        needsYouCount: 120,
        assistantUnread: 3,
        onSelectTab: () => {},
        onResetAgentDetail: () => {},
      }),
    );
    assert.match(tabBarHtml, /data-testid="experimental-mobile-tabbar"/);
    assert.match(tabBarHtml, /data-testid="mp-exp-tab-agents"[^>]*aria-current="page"/);
    assert.match(tabBarHtml, /data-testid="mp-exp-badge-agents">99\+</);
    assert.match(tabBarHtml, /data-testid="mp-exp-badge-assistant">3</);
    assert.match(tabBarHtml, />会话</);
    assert.match(tabBarHtml, />助理</);
    assert.match(tabBarHtml, />设置</);
    assert.equal(tabBarHtml.includes("mp-tab-devices"), false, "3-tab experimental bar must exclude devices tab");

    const prevSettings = storeMod.settingsStore.get();
    const prevLive = storeMod.liveStore.get();
    const prevAsst = assistantStore.get();
    const prevBot = projectBotStore.get();
    try {
      // Experimental mode: agents list shows 3-tab ExperimentalMobileTabBar + ExperimentalSessionsHubWeb
      // Set server first so server-change subscriber does not reset seeded assistant items.
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true });
      storeMod.liveStore.set({
        ...prevLive,
        link: "online",
        devices: { h1 },
        agents: { h1: [blockedAgent] },
      });
      assistantStore.set({ ...prevAsst, items: [pendingItem], unread: 1 });
      projectBotStore.set({ ...prevBot, overview });

      const baseShellProps = {
        onTab: () => {},
        onSelectAgent: () => {},
        workbenchAgent: null,
        onOpenWorkbench: () => {},
        onPairPhone: () => {},
        onConnectRelay: () => {},
        banner: null,
        overlays: null,
        fontSize: "14px",
      };

      const expAgentsHtml = renderWithToast(
        React.createElement(MobileAppShell, { ...baseShellProps, tab: "agents", selectedAgentKey: null }),
      );
      assert.match(expAgentsHtml, /data-testid="experimental-mobile-tabbar"/);
      assert.match(expAgentsHtml, /data-testid="experimental-sessions-hub-web"/);
      assert.match(expAgentsHtml, /data-testid="mp-exp-badge-agents">2</);

      // Experimental mode: agent detail auto-hides tabbar (`no-tabs`)
      const expDetailHtml = renderWithToast(
        React.createElement(MobileAppShell, { ...baseShellProps, tab: "agents", selectedAgentKey: "h1/1" }),
      );
      assert.match(expDetailHtml, /mp-shell is-v3 no-tabs/);
      assert.equal(expDetailHtml.includes('data-testid="experimental-mobile-tabbar"'), false, "agent detail must auto-hide tabbar");

      // Experimental mode: assistant tab renders ExperimentalAssistantHubWeb + tabbar
      const expAsstHtml = renderWithToast(
        React.createElement(MobileAppShell, { ...baseShellProps, tab: "assistant", selectedAgentKey: null }),
      );
      assert.match(expAsstHtml, /data-testid="experimental-assistant-hub-web"/);
      assert.match(expAsstHtml, /data-testid="experimental-mobile-tabbar"/);

      // Classic mode: assistant tab renders Classic AssistantView synchronously (outside Suspense) + classic 4-tab bar
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: false });
      const classicAsstHtml = renderWithToast(
        React.createElement(MobileAppShell, { ...baseShellProps, tab: "assistant", selectedAgentKey: null }),
      );
      assert.match(classicAsstHtml, /class="assistant-pane-root"/, "Classic AssistantView must render synchronously outside Suspense");
      assert.match(classicAsstHtml, /class="mp-tabbar"/);
      assert.match(classicAsstHtml, /data-tour="mp-tab-devices"/);
      assert.equal(classicAsstHtml.includes('data-testid="experimental-mobile-tabbar"'), false);
    } finally {
      storeMod.settingsStore.set(prevSettings);
      storeMod.liveStore.set(prevLive);
      assistantStore.set(prevAsst);
      projectBotStore.set(prevBot);
    }
  });

  test("3. ExperimentalSessionsHubWeb, MobileAgentsTab & ExperimentalAssistantHubWeb render triage, bot strip hide-when-0, Multi-Bot Room contract, and zero raw /v1/assistant/", () => {
    const h1 = makeDevice("h1", true, "MacBook");
    const h2 = makeDevice("h2", false, "Linux Box");
    const aBlocked = makeAgent({
      key: "h1/blk",
      deviceId: "h1",
      status: "blocked",
      title: "等待确认任务",
      interaction: { kind: "permission", source: "terminal", prompt: "请确认任务" },
      updatedAt: 3_000,
    });
    const aWorking = makeAgent({ key: "h1/wrk", deviceId: "h1", status: "working", title: "后台编译任务", updatedAt: 2_500 });
    const aIdle = makeAgent({ key: "h1/idl", deviceId: "h1", status: "idle", title: "空闲终端", updatedAt: 2_000 });
    const aOffline = makeAgent({
      key: "h2/off",
      deviceId: "h2",
      status: "blocked",
      title: "离线任务",
      interaction: { kind: "permission", source: "terminal", prompt: "离线确认" },
      updatedAt: 4_000,
    });

    const partitioned = partitionWebSessions([aIdle, aOffline, aWorking, aBlocked], { h1, h2 });
    assert.deepEqual(partitioned.needsYou.map((a) => a.key), ["h1/blk"]);
    assert.deepEqual(partitioned.working.map((a) => a.key), ["h1/wrk"]);
    assert.deepEqual(partitioned.rest.map((a) => a.key), ["h2/off", "h1/idl"]);

    // 1-line prioritized live status resolver
    assert.equal(resolveWebAssistantStatusLine({ online: false, busy: true, workingCount: 2 }), "等待重连…");
    assert.equal(
      resolveWebAssistantStatusLine({ online: true, pendingActionSummary: "执行发版", blockedTitle: "阻塞", busy: true, workingCount: 2 }),
      "等待确认 · 执行发版",
    );
    assert.equal(
      resolveWebAssistantStatusLine({ online: true, blockedTitle: "等待确认任务", busy: true, workingCount: 2 }),
      "需要输入 · 等待确认任务",
    );
    assert.equal(resolveWebAssistantStatusLine({ online: true, busy: true, busyLabel: "查日志", workingCount: 2 }), "正在执行 · 查日志");
    assert.equal(resolveWebAssistantStatusLine({ online: true, busy: false, workingCount: 2 }), "2 个会话运行中");
    assert.equal(resolveWebAssistantStatusLine({ online: true, busy: false, workingCount: 0 }), "随时待命");

    // Multi-Bot Room reply modes contract
    assert.deepEqual(BOT_REPLY_MODE_OPTIONS.map((o) => o.value), ["lead", "all", "mentions"]);

    const prevSettings = storeMod.settingsStore.get();
    const prevLive = storeMod.liveStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    const prevAsst = assistantStore.get();
    try {
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true });
      storeMod.liveStore.set({
        ...prevLive,
        link: "online",
        devices: { h1, h2 },
        agents: { h1: [aBlocked, aWorking, aIdle], h2: [aOffline] },
      });
      assistantStore.set({ ...prevAsst, items: [], busy: false });
      projectBotStore.set({ ...prevBot, overview: null });
      botCollaborationStore.set({ ...prevCollab, rooms: [], needsYou: null, webActiveRoomId: null });

      // MobileAgentsTab routes directly to ExperimentalSessionsHubWeb when mobileUiV3 is enabled
      const routedHtml = renderWithToast(
        React.createElement(MobileAgentsTab, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} }),
      );
      assert.match(routedHtml, /data-testid="experimental-sessions-hub-web"/);
      assert.match(routedHtml, /全部会话/);
      assert.match(routedHtml, /全部电脑/);
      assert.match(routedHtml, /需要你 · 1/);
      assert.match(routedHtml, /运行中 · 1/);
      assert.match(routedHtml, /空闲与全部 · 2/);
      assert.equal(routedHtml.includes("mp-exp-bot-strip"), false, "bot strip must stay hidden when 0 bots and 0 rooms");

      // Idle parent with active subagents in 运行中 renders "后台运行中" rather than "空闲"
      const aSubWorking = makeAgent({ key: "h1/sub", deviceId: "h1", status: "idle", subagentsWorking: 2, title: "子任务父会话", preview: "", updatedAt: 2_600 });
      storeMod.liveStore.set({
        ...prevLive,
        link: "online",
        devices: { h1, h2 },
        agents: { h1: [aBlocked, aWorking, aSubWorking, aIdle], h2: [aOffline] },
      });
      const subWorkingHtml = renderWithToast(
        React.createElement(MobileAgentsTab, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} }),
      );
      assert.match(subWorkingHtml, /运行中 · 2/);
      assert.match(subWorkingHtml, /子任务父会话[\s\S]*?后台运行中/);
      assert.equal(/子任务父会话[\s\S]{0,200}空闲/.test(subWorkingHtml), false, "idle parent with active subagents must say 后台运行中, not 空闲");
      storeMod.liveStore.set({
        ...prevLive,
        link: "online",
        devices: { h1, h2 },
        agents: { h1: [aBlocked, aWorking, aIdle], h2: [aOffline] },
      });

      // Classic MobileAgentsTab when mobileUiV3=false
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: false });
      const classicAgentsHtml = renderWithToast(
        React.createElement(MobileAgentsTab, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} }),
      );
      assert.match(classicAgentsHtml, /mp-agents-topbar/);
      assert.equal(classicAgentsHtml.includes('data-testid="experimental-sessions-hub-web"'), false);

      // Seed bot + Multi-Bot Room ({ roomId, name, memberBotIds, leadBotId, replyMode })
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 3_000,
          llmCalls: 0,
          activeProjectId: "bot-pm",
          totalProjects: 2,
          totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [
            {
              bot: { projectId: "bot-pm", name: "产品经理", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
              counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
              totalItems: 1,
              latestUpdatedAt: 1,
            },
            {
              bot: { projectId: "bot-rev", name: "审查官", repoPath: "/workspace/demo", color: "#2563EB", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
              counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
              totalItems: 0,
              latestUpdatedAt: 1,
            },
          ],
        },
      });
      botCollaborationStore.set({
        ...prevCollab,
        rooms: [
          {
            roomId: "room-exp-1",
            name: "发版评审室",
            memberBotIds: ["bot-pm", "bot-rev"],
            leadBotId: "bot-pm",
            replyMode: "mentions",
            sequence: 2,
            stoppedThroughSequence: 2,
            createdAt: 10,
            updatedAt: 20,
            messages: [
              { id: "m1", messageId: "m1", roomId: "room-exp-1", sequence: 1, role: "user", senderType: "user", senderId: "user", senderName: "你", text: "@审查官 检查边界", createdAt: 10 },
              { id: "m2", messageId: "m2", roomId: "room-exp-1", sequence: 2, role: "bot", botId: "bot-rev", senderType: "bot", senderId: "bot-rev", senderName: "审查官", text: "边界通过", createdAt: 20 },
            ],
          },
        ],
        webActiveRoomId: null,
      });

      const withBotsSessionsHtml = renderWithToast(
        React.createElement(ExperimentalSessionsHubWeb, { onSelectAgent: () => {}, onOpenDevices: () => {} }),
      );
      assert.match(withBotsSessionsHtml, /mp-exp-bot-strip/);
      assert.match(withBotsSessionsHtml, /产品经理/);
      assert.match(withBotsSessionsHtml, /发版评审室/);

      // ExperimentalAssistantHubWeb main view
      const asstMainHtml = renderWithToast(
        React.createElement(ExperimentalAssistantHubWeb, { onOpenAgent: () => {} }),
      );
      assert.match(asstMainHtml, /data-testid="experimental-assistant-hub-web"/);
      assert.match(asstMainHtml, /data-testid="experimental-web-needs-bell"/);
      assert.match(asstMainHtml, /data-testid="experimental-web-workspace-pill"/);
      assert.match(asstMainHtml, /工作空间 · 1 台电脑在线 · 1 个运行中/);
      assert.match(asstMainHtml, /需要输入 · 等待确认任务/);
      assert.equal(asstMainHtml.includes("/v1/assistant/"), false, "rendered ExperimentalAssistantHubWeb must NEVER expose raw /v1/assistant/");

      // ExperimentalAssistantHubWeb active Multi-Bot Room view
      botCollaborationStore.set((prev) => ({ ...prev, webActiveRoomId: "room-exp-1" }));
      const asstRoomHtml = renderWithToast(
        React.createElement(ExperimentalAssistantHubWeb, { onOpenAgent: () => {} }),
      );
      assert.match(asstRoomHtml, /发版评审室/);
      assert.match(asstRoomHtml, /2 位助理 · 点名回复/);
      assert.match(asstRoomHtml, /data-testid="experimental-web-room-stopped-badge"/);
      assert.match(asstRoomHtml, /已停止 #2/);
      assert.match(asstRoomHtml, /已停于此/);
      assert.match(asstRoomHtml, /审查官/);
      assert.equal(asstRoomHtml.includes("/v1/assistant/"), false, "rendered Multi-Bot Room must NEVER expose raw /v1/assistant/");
    } finally {
      storeMod.settingsStore.set(prevSettings);
      storeMod.liveStore.set(prevLive);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
      assistantStore.set(prevAsst);
    }
  });

  test("4. ExperimentalSettingsWeb & MobileSettingsTab render 4 sections + top 默认会话视图 Hero, 1-tap rollback to Classic, and omit portalDisplayMode", () => {
    assert.deepEqual(
      EXPERIMENTAL_WEB_SETTINGS_SECTIONS.map((s) => [s.id, s.title]),
      [
        ["computers", "电脑与连接"],
        ["appearance_alerts", "外观与提醒"],
        ["chat_assistant", "对话与助理"],
        ["about_diagnostics", "关于与诊断"],
      ],
    );

    const prevSettings = storeMod.settingsStore.get();
    try {
      storeMod.updateSettings({ mobileUiV3: true, defaultAgentMode: "chat" });
      const routedSettingsHtml = renderWithToast(
        React.createElement(MobileSettingsTab, { onPairPhone: () => {}, onConnectRelay: () => {} }),
      );
      assert.match(routedSettingsHtml, /data-testid="experimental-settings-web"/);
      assert.match(routedSettingsHtml, /data-testid="experimental-default-mode-hero"/);
      assert.match(routedSettingsHtml, /默认会话视图/);
      assert.match(routedSettingsHtml, /aria-selected="true"[^>]*>对话视图</);
      assert.match(routedSettingsHtml, /aria-selected="false"[^>]*>终端视图</);
      assert.match(routedSettingsHtml, /电脑与连接[\s\S]*外观与提醒[\s\S]*对话与助理[\s\S]*关于与诊断/);
      assert.match(routedSettingsHtml, /data-testid="setting-mobile-ui-v3"/);
      assert.match(routedSettingsHtml, /关闭即刻切回经典界面/);
      assert.equal(routedSettingsHtml.includes("跨端小窗默认显示"), false, "Experimental mobile settings must omit desktop-only portalDisplayMode");
      assert.equal(routedSettingsHtml.includes("portalDisplayMode"), false);

      // Toggling defaultAgentMode updates rendered selection immediately
      storeMod.updateSettings({ defaultAgentMode: "term" });
      const termModeHtml = renderWithToast(
        React.createElement(ExperimentalSettingsWeb, { onPairPhone: () => {}, onConnectRelay: () => {} }),
      );
      assert.match(termModeHtml, /aria-selected="false"[^>]*>对话视图</);
      assert.match(termModeHtml, /aria-selected="true"[^>]*>终端视图</);

      // 1-tap rollback: disabling mobileUiV3 immediately restores Classic MobileSettingsTab
      storeMod.updateSettings({ mobileUiV3: false });
      const classicSettingsHtml = renderWithToast(
        React.createElement(MobileSettingsTab, { onPairPhone: () => {}, onConnectRelay: () => {} }),
      );
      assert.match(classicSettingsHtml, /mp-settings-hero/);
      assert.match(classicSettingsHtml, /让小羊更合你心意/);
      assert.equal(classicSettingsHtml.includes('data-testid="experimental-settings-web"'), false);
    } finally {
      storeMod.settingsStore.set(prevSettings);
    }
  });

  test("5. mobile-v3.css uses Pocket tokens exclusively and all 7 real rendered H5 components obey Pocket UI & brand hygiene", () => {
    const css = readCss("src/styles/mobile-v3.css");
    assert.equal(css.toLowerCase().includes("#3fb68b"), false, "mobile-v3.css must replace #3fb68b with var(--mint-text)");
    assert.equal(css.toLowerCase().includes("#0169cc"), false, "mobile-v3.css must replace #0169cc with var(--primary)");
    assert.equal(css.includes(":has("), false, "mobile-v3.css must not use :has()");
    assert.match(css, /\.mp-exp-tabbar\b/);
    assert.match(css, /grid-template-columns:\s*repeat\(3,/);
    assert.match(css, /var\(--mint-text\)/);
    assert.match(css, /var\(--primary\)/);
    assert.match(css, /\.mp-v3-filters\s*\{[^}]*overflow-x:\s*auto/s);
    assert.match(css, /\.mp-v3-task-badges\s*\{[^}]*flex-wrap:\s*wrap/s);

    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
    // Allow Radix Select's visually-hidden aria-hidden="true" form sync element while banning any visible native OS control
    const NATIVE_RE = /<(?:select|option)\b(?![^>]*aria-hidden="true")|<input\b(?![^>]*aria-hidden="true")[^>]*type=["'](?:checkbox|radio|range|color|date)["']/;

    const prevSettings = storeMod.settingsStore.get();
    const prevLive = storeMod.liveStore.get();
    const prevAsst = assistantStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    try {
      const sampleDev = makeDevice("h1", true, "Mac Studio");
      const sampleAgent = makeAgent({ key: "h1/1", deviceId: "h1", status: "blocked", title: "阻塞会话" });
      storeMod.liveStore.set({ ...prevLive, link: "online", devices: { h1: sampleDev }, agents: { h1: [sampleAgent] } });
      assistantStore.set({ ...prevAsst, items: [], unread: 0, busy: false });
      projectBotStore.set({ ...prevBot, overview: null });
      botCollaborationStore.set({ ...prevCollab, rooms: [], needsYou: null, webActiveRoomId: null });
      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true });

      const renderedViews: Array<[string, string]> = [
        [
          "ExperimentalMobileTabBar",
          renderWithToast(
            React.createElement(ExperimentalMobileTabBar, {
              activeTab: "agents",
              needsYouCount: 2,
              assistantUnread: 1,
              onSelectTab: () => {},
              onResetAgentDetail: () => {},
            }),
          ),
        ],
        [
          "ExperimentalSessionsHubWeb",
          renderWithToast(React.createElement(ExperimentalSessionsHubWeb, { onSelectAgent: () => {}, onOpenDevices: () => {} })),
        ],
        [
          "ExperimentalAssistantHubWeb",
          renderWithToast(React.createElement(ExperimentalAssistantHubWeb, { onOpenAgent: () => {} })),
        ],
        [
          "ExperimentalSettingsWeb",
          renderWithToast(React.createElement(ExperimentalSettingsWeb, { onPairPhone: () => {}, onConnectRelay: () => {} })),
        ],
        [
          "MobileAppShell(v3)",
          renderWithToast(
            React.createElement(MobileAppShell, {
              tab: "agents",
              onTab: () => {},
              selectedAgentKey: null,
              onSelectAgent: () => {},
              workbenchAgent: null,
              onOpenWorkbench: () => {},
              onPairPhone: () => {},
              onConnectRelay: () => {},
              banner: null,
              overlays: null,
              fontSize: "14px",
            }),
          ),
        ],
        [
          "MobileAgentsTab(v3)",
          renderWithToast(React.createElement(MobileAgentsTab, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} })),
        ],
        [
          "MobileSettingsTab(v3)",
          renderWithToast(React.createElement(MobileSettingsTab, { onPairPhone: () => {}, onConnectRelay: () => {} })),
        ],
      ];

      storeMod.settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: false });
      renderedViews.push(
        [
          "MobileAgentsTab(classic)",
          renderWithToast(React.createElement(MobileAgentsTab, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} })),
        ],
        [
          "MobileSettingsTab(classic)",
          renderWithToast(React.createElement(MobileSettingsTab, { onPairPhone: () => {}, onConnectRelay: () => {} })),
        ],
      );

      for (const [name, html] of renderedViews) {
        assert.ok(html.length > 0, `${name} must render non-empty markup`);
        assert.equal(EMOJI_RE.test(html), false, `${name} rendered output must contain ZERO emojis`);
        assert.equal(RETIRED_RE.test(html), false, `${name} rendered output must contain ZERO retired wording`);
        assert.equal(NATIVE_RE.test(html), false, `${name} rendered output must contain ZERO forbidden native OS controls`);
        assert.equal(html.includes("/v1/assistant/"), false, `${name} rendered output must contain ZERO raw /v1/assistant/ endpoints`);
      }
    } finally {
      storeMod.settingsStore.set(prevSettings);
      storeMod.liveStore.set(prevLive);
      assistantStore.set(prevAsst);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
    }
  });
});
