/**
 * Regression & contract suite for v0.3.47-beta.1 Desktop P0 close/delete fixes,
 * multi-bot sidebar & collaboration rooms, and AssistantView stability fixes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import type net from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { BotRoomRecord } from "../src/lib/botCollaborationClient.ts";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_close_multibot_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_close_multibot_radix_dialog.mjs", import.meta.url).href;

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
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("virtual-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { overlayStore, ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantProjectProxyCard } = await import("../src/components/AssistantProjectProxyCard.tsx");
const { BotActivityPanel } = await import("../src/components/BotActivityPanel.tsx");
const { ProjectBotDrawer, ProjectOverviewStrip } = await import("../src/components/ProjectBotDrawer.tsx");
const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover.tsx");
const { AssistantTurnProgressPreview, AssistantView } = await import("../src/views/AssistantView.tsx");
const { RichMarkdown } = await import("../src/lib/markdown.tsx");
const { BotTeamRosterSection } = await import("../src/components/BotTeamRosterSection.tsx");
const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
const { ShellSidebar } = await import("../src/shell/ShellSidebar.tsx");
const { closeDeletedFileTabsInShell, requestClosePane, ShellMain } = await import("../src/shell/ShellWork.tsx");
const {
  closeTabPane,
  closeTabsForSpace,
  openAgentTab,
  openFileTab,
  shellStore,
  splitTabPane,
  tabLeaves,
} = await import("../src/shell/shellStore.ts");
const {
  BOT_PRESET_TEMPLATES,
  BOT_REPLY_MODE_OPTIONS,
  botCollaborationStore,
  buildSpaceBindingChoices,
  computeAnchoredPopoverBox,
  createBotRoom,
  deleteBotRoom,
  loadBotRooms,
  loadNeedsYouSnapshot,
  normalizeBotRoomRecord,
  sendBotRoomMessage,
  stopBotRoom,
} = await import("../src/lib/botCollaborationClient.ts");
const {
  deleteProjectBot,
  projectBotStore,
} = await import("../src/lib/projectBotClient.ts");
const { assistantConfigStore, assistantStore } = await import("../src/lib/assistant.ts");
const {
  ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
  createInitialScrollIntentSnapshot,
  evaluateAssistantScrollTransition,
  hasActiveUpwardUserIntent,
  isNearScrollBottom,
} = await import("../src/lib/assistantScrollFocus.ts");
const { normalizeReasoningText, splitStableMarkdownPrefix } = await import("../src/lib/smoothStream.ts");
const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
const { native } = await import("../src/lib/native.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

function readStyle(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), "utf8");
}

describe("v0.3.47-beta.1 Part 1: Pane close clipping, split guards, hostd kill & cross-agent delete", () => {
  test("shell.css guarantees .v3-act-close never clips across pane widths and --ts font scales", () => {
    const css = readStyle("styles/shell.css");
    assert.match(css, /@container\s+panehead\s*\(\s*max-width:\s*880px\s*\)\s*\{[\s\S]*?\.v3-pane-tool-btn\s*>\s*span\s*\{\s*display:\s*none;/);
    for (const bp of [880, 700, 580, 480, 420, 360, 300, 210, 130]) {
      assert.match(css, new RegExp(`@container\\s+panehead\\s*\\(\\s*max-width:\\s*${bp}px\\s*\\)`), `missing @container panehead ${bp}px`);
    }
    assert.match(css, /\.v3-pane-head\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    assert.match(css, /\.v3-pane-actions\s*\{[^}]*flex-shrink:\s*0;/s);
    assert.match(css, /\.v3-act-close\s*\{[^}]*flex-shrink:\s*0;/s);
    assert.match(css, /@container\s+panehead\s*\(\s*max-width:\s*880px\s*\)/, "panehead 880px collapse query must cover 681-780px gap");
  });

  test("ShellWork requestClosePane ignores stale paneId, mixed split closes only target leaf, and killLiveAgent invokes hostd terminal.kill RPC (never localTermKill)", async () => {
    const prevShell = shellStore.get();
    const prevLive = liveStore.get();
    const prevSettings = settingsStore.get();
    const origMockCall = mockApi.call;
    const origLocalTermKill = native.localTermKill;
    const rpcCalls: Array<{ to: string; method: string; params: unknown }> = [];
    let localKillCalls = 0;

    try {
      settingsStore.set({ ...prevSettings, server: DEMO_URL });
      mockApi.call = (async (to: string, method: string, params: unknown) => {
        rpcCalls.push({ to, method, params });
        return { ok: true } as never;
      }) as typeof mockApi.call;
      native.localTermKill = (async () => {
        localKillCalls += 1;
      }) as typeof native.localTermKill;

      liveStore.set({
        ...prevLive,
        devices: {
          "dev-1": { id: "dev-1", name: "Workstation", kind: "host", platform: "mac", online: true, createdAt: 1, lastSeenAt: 1 },
        },
        agents: {
          "dev-1": [
            { key: "dev-1/hc:a1", deviceId: "dev-1", localId: "a1", source: "hc", harness: "codex", title: "A1", where: "sp-close", status: "idle", isShell: false, updatedAt: 10 } as never,
            { key: "dev-1/hc:sh1", deviceId: "dev-1", localId: "sh1", source: "hc", harness: "zsh", title: "zsh", where: "sp-close", status: "idle", isShell: true, updatedAt: 10 } as never,
          ],
        },
      });
      shellStore.set({ ...prevShell, tabs: [], active: null, activeBySpace: {}, selectedSpace: "dev-1\u0000sp-close" });
      openAgentTab("dev-1/hc:a1", "chat");
      const tab = shellStore.get().tabs[0]!;
      const firstLeaf = tabLeaves(tab)[0]!;

      // Stale paneId must NEVER close the single remaining leaf/tab
      requestClosePane(tab.id, "stale-pane-id-does-not-exist");
      assert.equal(shellStore.get().tabs.length, 1, "stale paneId must not close remaining tab");

      // Mixed split: agent + ai-browser -> render real ShellMain, then closing ai-browser leaf preserves agent leaf
      splitTabPane(tab.id, firstLeaf.id, "right", {
        kind: "ai-browser",
        hostId: "dev-1",
        spaceId: "bs-1",
        title: "AI 浏览器",
      });
      const splitTab = shellStore.get().tabs.find((t) => t.id === tab.id)!;
      const leaves = tabLeaves(splitTab);
      assert.equal(leaves.length, 2);
      const splitHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ShellMain, { onNewTerminal: () => {}, onNewAgent: () => {}, onSplitNewTerminal: () => {} }),
        ),
      );
      assert.ok(splitHtml.includes("AI 浏览器"), "mixed split ShellMain must render AI 浏览器 pane");

      const aiLeaf = leaves.find((l) => l.content.kind === "ai-browser")!;
      closeTabPane(tab.id, aiLeaf.id);

      const afterClose = shellStore.get().tabs.find((t) => t.id === tab.id);
      assert.ok(afterClose, "sibling tab must stay alive after closing split ai-browser leaf");
      assert.deepEqual(tabLeaves(afterClose).map((l) => l.content.kind), ["agent"]);

      // Closing an unshared idle bare shell executes killLiveAgent immediately -> must use hostd RPC terminal.kill, NEVER localTermKill
      openAgentTab("dev-1/hc:sh1", "term");
      const shellTab = shellStore.get().tabs.find((t) => tabLeaves(t).some((l) => l.content.kind === "agent" && l.content.agentKey === "dev-1/hc:sh1"))!;
      const shellLeaf = tabLeaves(shellTab)[0]!;
      requestClosePane(shellTab.id, shellLeaf.id);
      await Promise.resolve();

      assert.equal(localKillCalls, 0, "killLiveAgent must NEVER bypass hostd with native.localTermKill");
      assert.ok(
        rpcCalls.some((c) => c.to === "dev-1" && c.method === "terminal.kill" && (c.params as { agent?: string })?.agent === "dev-1/hc:sh1"),
        "killLiveAgent must call rpcCall(deviceId, 'terminal.kill', { agent })",
      );
      assert.equal(
        (liveStore.get().agents["dev-1"] ?? []).some((a) => a.key === "dev-1/hc:sh1"),
        false,
        "killed bare shell must be optimistically removed from liveStore",
      );
    } finally {
      mockApi.call = origMockCall;
      native.localTermKill = origLocalTermKill;
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      shellStore.set(prevShell);
    }
  });

  test("closeDeletedFileTabsInShell matches normalized absPath across local & sibling agents while preserving unrelated cwds", () => {
    const prevShell = shellStore.get();
    const prevLive = liveStore.get();
    try {
      liveStore.set({
        ...prevLive,
        agents: {
          "dev-1": [
            { key: "dev-1/hc:a1", deviceId: "dev-1", localId: "a1", title: "A1", status: "idle", cwd: "/workspace/repo" } as never,
            { key: "dev-1/hc:a2", deviceId: "dev-1", localId: "a2", title: "A2", status: "idle", cwd: "/workspace/repo" } as never,
            { key: "dev-1/hc:other", deviceId: "dev-1", localId: "other", title: "Other", status: "idle", cwd: "/workspace/other-repo" } as never,
          ],
        },
      });
      shellStore.set({ ...prevShell, tabs: [], active: null, activeBySpace: {}, selectedSpace: "sp-del" });

      openFileTab("local", "src/mod/a.ts", "a.ts", { absPath: "/workspace/repo//src/mod/a.ts", spaceKey: "sp-del" });
      openFileTab("dev-1/hc:a2", "src/mod/b.ts", "b.ts", { spaceKey: "sp-del" });
      openFileTab("dev-1/hc:other", "src/mod/a.ts", "a.ts", { spaceKey: "sp-del" });

      const closed = closeDeletedFileTabsInShell("dev-1/hc:a1", "src/mod", true, "/workspace/repo");
      assert.equal(closed, 2, "must close local absPath pane and sibling same-cwd pane");
      const remaining = shellStore.get().tabs.flatMap((t) => tabLeaves(t));
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.content.kind === "file" ? remaining[0].content.agentKey : "", "dev-1/hc:other");
    } finally {
      shellStore.set(prevShell);
      liveStore.set(prevLive);
    }
  });

  test("ShellSidebar omits SidebarBotsBlock in expanded & collapsed modes (migrated to right dock BotTeamRosterSection), closeTabsForSpace clears target space only, and ProjectBotDrawer + BotActivityPanel mount live modals", () => {
    const prevShell = shellStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    try {
      projectBotStore.set({
        ...prevBot,
        drawerOpen: true,
        overview: {
          generatedAt: Date.now(),
          llmCalls: 0,
          activeProjectId: "bot-sb",
          totalProjects: 1,
          totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [{
            bot: {
              projectId: "bot-sb", name: "侧栏助理", repoPath: "/workspace/sb", color: "#E11D48",
              soulSummary: "侧栏跟进", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 2,
            },
            counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
            totalItems: 1,
            latestUpdatedAt: 2,
          }],
        },
      });
      botCollaborationStore.set({ ...prevCollab, panelOpen: true, panelTab: "overview", panelBotId: "bot-sb" });

      const expandedSidebarHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ShellSidebar, {
            collapsed: false,
            onToggleCollapse: () => {},
            onOpenSettings: () => {},
            onOpenDevices: () => {},
            onPairPhone: () => {},
            onConnectRelay: () => {},
          }),
        ),
      );
      assert.equal(expandedSidebarHtml.includes('data-testid="sidebar-bots-block"'), false, "ShellSidebar must NOT mount SidebarBotsBlock");
      assert.equal(expandedSidebarHtml.includes('data-testid="sidebar-bots-new-btn"'), false, "ShellSidebar must NOT mount sidebar bot stubs");

      const collapsedSidebarHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ShellSidebar, {
            collapsed: true,
            onToggleCollapse: () => {},
            onOpenSettings: () => {},
            onOpenDevices: () => {},
            onPairPhone: () => {},
            onConnectRelay: () => {},
          }),
        ),
      );
      assert.equal(collapsedSidebarHtml.includes('data-testid="sidebar-bots-block"'), false, "collapsed ShellSidebar must NOT mount SidebarBotsBlock");
      assert.equal(collapsedSidebarHtml.includes('data-testid="sidebar-bots-rail-btn"'), false);

      // Verify right floating dock mounts BotTeamRosterSection instead
      const dockCardHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AssistantDotCompanionCard, {
            visible: true,
            onSelectSpace: () => {},
            onOpenBrowserHub: () => {},
            onClose: () => {},
            onCall: () => {},
          }),
        ),
      );
      assert.ok(dockCardHtml.includes('data-testid="bot-team-roster"'), "AssistantDotCompanionCard must mount BotTeamRosterSection");
      assert.ok(dockCardHtml.includes("侧栏助理"));
      assert.ok(dockCardHtml.includes('data-testid="bot-team-add-toggle-btn"'));

      // Verify closeTabsForSpace closes target space tabs & resets selectedSpace while preserving unrelated spaces
      const prevLiveForSpace = liveStore.get();
      try {
        const spAgentA = { key: "dev-1/hc:sp-a", deviceId: "dev-1", localId: "sp-a", source: "hc", harness: "codex", title: "A", where: "space-a", status: "idle", updatedAt: 1 } as never;
        const spAgentB = { key: "dev-1/hc:sp-b", deviceId: "dev-1", localId: "sp-b", source: "hc", harness: "codex", title: "B", where: "space-b", status: "idle", updatedAt: 1 } as never;
        liveStore.set({ ...prevLiveForSpace, agents: { "dev-1": [spAgentA, spAgentB] } });
        const byKey = new Map([
          ["dev-1/hc:sp-a", spAgentA],
          ["dev-1/hc:sp-b", spAgentB],
        ]);
        const lookup = (k: string) => byKey.get(k);
        shellStore.set({ ...prevShell, tabs: [], active: null, activeBySpace: {}, selectedSpace: "dev-1\u0000space-a" });
        openAgentTab("dev-1/hc:sp-a", "chat", { lookupAgent: lookup });
        openAgentTab("dev-1/hc:sp-b", "chat", { lookupAgent: lookup, followSpace: false });
        closeTabsForSpace("dev-1\u0000space-a", lookup);
        assert.equal(shellStore.get().selectedSpace, null);
        assert.equal(shellStore.get().tabs.length, 1);
        const remainingLeaf = tabLeaves(shellStore.get().tabs[0]!)[0]!;
        assert.equal(remainingLeaf.content.kind === "agent" ? remainingLeaf.content.agentKey : "", "dev-1/hc:sp-b");
      } finally {
        liveStore.set(prevLiveForSpace);
      }

      // Verify ProjectBotDrawer & BotActivityPanel render full modal dialogs when open
      const drawerHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectBotDrawer)));
      assert.ok(drawerHtml.includes('data-testid="project-bot-drawer"'));
      assert.ok(drawerHtml.includes("协作助理管理"));
      assert.ok(drawerHtml.includes("侧栏助理"));

      const panelHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotActivityPanel)));
      assert.ok(panelHtml.includes('data-testid="bot-activity-panel"'));
      assert.ok(panelHtml.includes("协作助理与多助理房间"));
    } finally {
      shellStore.set(prevShell);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
    }
  });
});

describe("v0.3.47-beta.1 Part 2: Multi-bot UX, zero empty strip, exact room contract & fallbacks", () => {
  test("ProjectOverviewStrip returns empty markup when 0 projects exist and ProjectBotDrawer + AssistantProjectProxyCard render cleanly with zero internal jargon", () => {
    const prevBotState = projectBotStore.get();
    try {
      projectBotStore.set({ ...prevBotState, overview: null });
      const htmlNull = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.equal(htmlNull.includes("project-overview-strip"), false, "null overview must render null");

      projectBotStore.set({
        ...prevBotState,
        overview: {
          generatedAt: Date.now(),
          llmCalls: 0,
          activeProjectId: null,
          totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [],
        },
      });
      const htmlEmpty = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.equal(htmlEmpty.includes("project-overview-strip"), false, "0 projects must render null");

      const seededBot = {
        projectId: "bot-alpha",
        name: "网关推进",
        repoPath: "/workspace/gateway",
        color: "#E11D48",
        soulSummary: "推进网关任务",
        memorySummary: "",
        secretGrants: [],
        advisorEnabled: true,
        createdAt: 1,
        updatedAt: 2,
      };
      const seededItem = {
        itemId: "item-1",
        projectId: "bot-alpha",
        title: "确认网关路由方案",
        summary: "需要拍板超时与熔断策略",
        status: "needs_you" as const,
        cardKind: "alignment" as const,
        alignment: {
          goal: "统一错误映射",
          outOfScope: "不改动鉴权协议",
        },
        createdAt: 1,
        updatedAt: 2,
      };

      projectBotStore.set({
        ...prevBotState,
        drawerOpen: true,
        drawerProjectId: "bot-alpha",
        overview: {
          generatedAt: Date.now(),
          llmCalls: 0,
          activeProjectId: "bot-alpha",
          totalProjects: 1,
          totals: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [{
            bot: seededBot,
            counts: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 0, canceled: 0 },
            totalItems: 3,
            latestUpdatedAt: 2,
            latestNeedsYouItem: seededItem,
          }],
        },
      });
      const htmlSeeded = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.ok(htmlSeeded.includes('data-testid="project-overview-strip"'));
      assert.ok(htmlSeeded.includes("asst-project-overview-strip"));
      assert.ok(htmlSeeded.includes("工作中 2"));

      const drawerHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectBotDrawer)));
      assert.ok(drawerHtml.includes('data-testid="project-bot-drawer"'));
      assert.ok(drawerHtml.includes("按空间独立隔离"));

      const proxyHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, { bot: seededBot, item: seededItem })),
      );
      assert.ok(proxyHtml.includes('data-testid="assistant-project-proxy-card"'));
      assert.ok(proxyHtml.includes('data-testid="proxy-alignment-box"'));
      assert.ok(proxyHtml.includes('data-testid="proxy-accept-all-btn"'));
      assert.ok(proxyHtml.includes('data-testid="proxy-consult-advisor-btn"'));
      assert.ok(proxyHtml.includes("方案确认进度"));

      for (const forbidden of ["60 秒零模型消耗", "跨项目硬隔离", "需求对齐 6 要素", "临时密钥授权"]) {
        assert.equal(drawerHtml.includes(forbidden), false, `rendered ProjectBotDrawer must not include "${forbidden}"`);
        assert.equal(proxyHtml.includes(forbidden), false, `rendered AssistantProjectProxyCard must not include "${forbidden}"`);
        assert.equal(htmlSeeded.includes(forbidden), false, `rendered ProjectOverviewStrip must not include "${forbidden}"`);
      }

      const rosterHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotTeamRosterSection)));
      assert.ok(rosterHtml.includes('data-testid="bot-team-roster"'));
      assert.ok(rosterHtml.includes("网关推进"));
      assert.ok(rosterHtml.includes('data-testid="bot-team-needs-bot-alpha"'));
    } finally {
      projectBotStore.set(prevBotState);
    }
  });

  test("deleteProjectBot clears drawerProjectId & active selection, and botCollaborationClient honors exact needs-you / bot-rooms contract + fallback", async (t) => {
    const roomsMap = new Map<string, BotRoomRecord>();
    let needsYou404 = false;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      let body: Record<string, unknown> = {};
      if (req.method === "POST" || req.method === "PATCH") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw) body = JSON.parse(raw) as Record<string, unknown>;
      }
      if (p === "/v1/assistant/project-bots/bot-del" && req.method === "DELETE") return send(200, { ok: true });
      if (p === "/v1/assistant/project-bots/overview" && req.method === "GET") {
        return send(200, {
          generatedAt: Date.now(), llmCalls: 0, activeProjectId: null, totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, projects: [],
        });
      }
      if (p === "/v1/assistant/needs-you" && req.method === "GET") {
        if (needsYou404) return send(404, { error: "not_found" });
        return send(200, {
          generatedAt: Date.now(),
          nowCount: 1,
          todayCount: 1,
          items: [{ id: "ny-1", source: "project_bot", urgency: "now", title: "确认接口字段", summary: "待拍板", projectId: "bot-1", updatedAt: Date.now() }],
        });
      }
      if (p === "/v1/assistant/bot-rooms" && req.method === "GET") {
        return send(200, { rooms: [...roomsMap.values()] });
      }
      if (p === "/v1/assistant/bot-rooms" && req.method === "POST") {
        const room: BotRoomRecord = {
          roomId: "room-1",
          name: String(body.name || "联调房间"),
          memberBotIds: Array.isArray(body.memberBotIds) ? (body.memberBotIds as string[]) : [],
          leadBotId: typeof body.leadBotId === "string" ? body.leadBotId : null,
          replyMode: body.replyMode === "all" || body.replyMode === "mentions" ? body.replyMode : "lead",
          messages: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        roomsMap.set(room.roomId, room);
        return send(200, { room });
      }
      if (p === "/v1/assistant/bot-rooms/room-1/messages" && req.method === "POST") {
        const room = roomsMap.get("room-1")!;
        room.messages.push({
          id: "m-1", roomId: "room-1", senderType: "user", senderId: "user", senderName: "我",
          text: String(body.text || ""), mentions: Array.isArray(body.mentions) ? (body.mentions as string[]) : [], createdAt: Date.now(),
        });
        room.busy = true;
        return send(200, { room });
      }
      if (p === "/v1/assistant/bot-rooms/room-1/stop" && req.method === "POST") {
        const room = roomsMap.get("room-1")!;
        room.busy = false;
        return send(200, { ok: true, room });
      }
      if (p === "/v1/assistant/bot-rooms/room-1" && req.method === "DELETE") {
        roomsMap.delete("room-1");
        return send(200, { ok: true });
      }
      return send(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    const prevLive = liveStore.get();

    t.after(async () => {
      settingsStore.set(prevSettings);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
      liveStore.set(prevLive);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    projectBotStore.set({
      ...prevBot,
      drawerOpen: true,
      drawerProjectId: "bot-del",
      overview: {
        generatedAt: Date.now(), llmCalls: 0, activeProjectId: "bot-del", totalProjects: 1,
        totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        projects: [{
          bot: {
            projectId: "bot-del", name: "待删助理", repoPath: "/workspace/del", color: "#E11D48",
            soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1,
          },
          counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 0,
          latestUpdatedAt: 1,
        }],
      },
    });

    await deleteProjectBot("bot-del");
    assert.equal(projectBotStore.get().drawerProjectId, null, "deleteProjectBot must clear drawerProjectId");
    assert.equal(projectBotStore.get().overview?.activeProjectId, null, "deleteProjectBot must clear activeProjectId");
    assert.equal(projectBotStore.get().overview?.projects.length, 0);

    // Exact needs-you API & 404 fallback
    const liveNy = await loadNeedsYouSnapshot();
    assert.equal(liveNy.nowCount, 1);
    assert.equal(liveNy.todayCount, 1);
    assert.equal(liveNy.items[0]?.id, "ny-1");

    needsYou404 = true;
    liveStore.set({
      ...prevLive,
      agents: {
        "dev-1": [{ key: "dev-1/hc:blk", deviceId: "dev-1", localId: "blk", title: "阻塞会话", status: "blocked", cwd: "/workspace/blk" } as never],
      },
    });
    const fallbackNy = await loadNeedsYouSnapshot();
    assert.equal(fallbackNy.nowCount, 1);
    assert.equal(fallbackNy.items[0]?.agentKey, "dev-1/hc:blk");

    // Exact bot-rooms contract: { roomId, name, memberBotIds, leadBotId, replyMode }
    assert.deepEqual(BOT_REPLY_MODE_OPTIONS.map((o) => o.value), ["lead", "all", "mentions"]);
    assert.equal(BOT_PRESET_TEMPLATES.length, 4);

    const created = await createBotRoom({
      name: "发布前联调",
      memberBotIds: ["bot-1", "bot-2"],
      leadBotId: "bot-1",
      replyMode: "mentions",
    });
    assert.equal(created.roomId, "room-1");
    assert.deepEqual(created.memberBotIds, ["bot-1", "bot-2"]);
    assert.equal(created.leadBotId, "bot-1");
    assert.equal(created.replyMode, "mentions");

    const listed = await loadBotRooms();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.roomId, "room-1");

    const afterMsg = await sendBotRoomMessage("room-1", "@代码审查 看一下边界", ["bot-2"]);
    assert.equal(afterMsg?.messages.length, 1);
    assert.equal(afterMsg?.busy, true);

    await stopBotRoom("room-1");
    assert.equal(botCollaborationStore.get().rooms[0]?.busy, false);

    await deleteBotRoom("room-1");
    assert.equal(botCollaborationStore.get().rooms.length, 0);

    // Defensive normalization & Space binding helper
    assert.equal(normalizeBotRoomRecord({}), null);
    const choices = buildSpaceBindingChoices(
      { "dev-1": { id: "dev-1", name: "Workstation", kind: "host", platform: "mac", online: true } },
      { "dev-1": [{ id: "sp-1", name: "核心仓库", folder: "/workspace/core", tabs: 1, terminals: 2 }] },
      {},
    );
    assert.equal(choices[0]?.spaceId, "sp-1");
    assert.equal(choices[0]?.repoPath, "/workspace/core");
    assert.equal(choices[choices.length - 1]?.value, "__custom__");
  });
});

describe("v0.3.47-beta.1 Part 3: AssistantView scroll, streaming markdown, portaled popovers & effort default", () => {
  test("AssistantView renders stable/tail streaming prose, streaming thinking trace, truthful 默认 effort (never fabricated medium), unified 72px scroll guard, and clamped popover math", () => {
    const cssSrc = readStyle("styles/assistant-call.css");
    assert.match(cssSrc, /\.v3-ump-search-input\s*\{[^}]*appearance:\s*none;/s);
    assert.equal(cssSrc.includes("#10B981"), false, "assistant-call.css must use var(--mint-text) instead of hardcoded #10B981");

    // Unified 72px near-bottom scroll threshold & programmatic smooth-scroll intent guard
    assert.equal(ASSISTANT_SCROLL_PIN_THRESHOLD_PX, 72);
    assert.equal(isNearScrollBottom({ scrollTop: 928, clientHeight: 600, scrollHeight: 1600 }), true);
    assert.equal(isNearScrollBottom({ scrollTop: 927, clientHeight: 600, scrollHeight: 1600 }), false);
    const progIntent = { ...createInitialScrollIntentSnapshot(), lastUpwardInputAtMs: 1_000, programmaticScrollDepth: 1 };
    assert.equal(hasActiveUpwardUserIntent(progIntent, 1_050), false, "programmatic smooth scroll must suppress upward unpin");
    const progTransition = evaluateAssistantScrollTransition({
      wasPinned: true,
      prevScrollTop: 1000,
      scrollTop: 960,
      scrollHeight: 1600,
      clientHeight: 600,
      hasUpwardUserIntent: true,
      isProgrammatic: true,
    });
    assert.equal(progTransition.pinned, true);
    assert.equal(progTransition.showJumpToLatest, false);

    // Stable markdown prefix splitting keeps completed paragraphs memoized and never splits open code fences
    const splitNormal = splitStableMarkdownPrefix("First completed paragraph.\n\nSecond **streaming", 0);
    assert.equal(splitNormal.stable, "First completed paragraph.");
    assert.equal(splitNormal.tail, "\nSecond **streaming");
    const splitOpenFence = splitStableMarkdownPrefix("```ts\nconst a = 1;\n\nconst b = 2;", 0);
    assert.equal(splitOpenFence.stable, "");
    assert.equal(splitOpenFence.tail, "```ts\nconst a = 1;\n\nconst b = 2;");

    // Viewport clamping math for portaled popovers
    const clampedRight = computeAnchoredPopoverBox({ left: 1180, top: 720, bottom: 748, width: 120 }, 476, 1280, 800);
    assert.ok(clampedRight.left >= 8 && clampedRight.left + clampedRight.maxWidth <= 1272);
    const clampedNarrow = computeAnchoredPopoverBox({ left: 4, top: 640, bottom: 668, width: 100 }, 476, 360, 700);
    assert.ok(clampedNarrow.left >= 8 && clampedNarrow.left + clampedNarrow.maxWidth <= 352);

    // overlayStore open-count accounting stays balanced
    const prevOverlay = overlayStore.get().open;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    assert.equal(overlayStore.get().open, prevOverlay + 1);
    overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    assert.equal(overlayStore.get().open, prevOverlay);

    // Real compiled AssistantView & AssistantTurnProgressPreview rendering
    const prevAsst = assistantStore.get();
    const prevCfg = assistantConfigStore.get();
    const prevSettings = settingsStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4" }], // effort intentionally unset
        } as never,
      });
      assistantStore.set({
        ...prevAsst,
        loaded: true,
        ready: true,
        busy: true,
        busyLabel: "整理中",
        items: [
          {
            id: "m-stream-1",
            role: "assistant",
            ts: 1_700_000_000_000,
            streaming: true,
            thinking: "Checking **boundary\n\n```ts\nconst x = 1",
            thinkingStreaming: true,
            text: "Completed summary paragraph.\n\nActive **tail",
          },
        ],
      });

      const viewHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantView, { onOpenAgent: () => {} })),
      );
      assert.ok(viewHtml.includes('class="asst-prose-stable"'), "AssistantView must render stable markdown container");
      assert.ok(viewHtml.includes('class="asst-prose-tail"'), "AssistantView must render streaming tail markdown container");
      assert.ok(viewHtml.includes("Completed summary paragraph."));
      assert.ok(viewHtml.includes("chat-stream-caret"));
      assert.ok(viewHtml.includes('data-testid="assistant-thinking-trace"'));
      // When streaming prose has already started, live activity hands off from thinking trace to prose caret (avoiding duplicate spinners).
      assert.ok(viewHtml.includes('data-turn-active="0"'));
      assert.ok(viewHtml.includes('data-testid="assistant-effort-switcher"'), "AssistantView must render thinking effort switcher");

      // While thinking-only (before streaming prose text arrives), thinking trace keeps data-turn-active="1".
      assistantStore.set({
        ...prevAsst,
        loaded: true,
        ready: true,
        busy: true,
        busyLabel: "整理中",
        items: [
          {
            id: "m-stream-think-only",
            role: "assistant",
            ts: 1_700_000_000_000,
            streaming: true,
            thinking: "Checking boundary",
            thinkingStreaming: true,
            text: "",
          },
        ],
      });
      const thinkOnlyHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantView, { onOpenAgent: () => {} })),
      );
      assert.ok(thinkOnlyHtml.includes('data-testid="assistant-thinking-trace"'));
      assert.ok(thinkOnlyHtml.includes('data-turn-active="1"'));

      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 2,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4", effort: "high" }],
        } as never,
      });
      const highEffortViewHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantView, { onOpenAgent: () => {} })),
      );
      assert.ok(highEffortViewHtml.includes("composer-effort-btn is-elevated"), "explicit high effort must reflect elevated state in AssistantView");

      const previewActiveHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AssistantTurnProgressPreview, {
            item: {
              id: "tp-1",
              role: "assistant",
              ts: 1_700_000_000_000,
              thinking: "Analyzing **edge",
              thinkingStreaming: true,
              text: "",
            },
            isTurnActive: true,
          }),
        ),
      );
      assert.ok(previewActiveHtml.includes('data-testid="assistant-thinking-trace"'));
      assert.ok(previewActiveHtml.includes('data-turn-active="1"'));
      assert.ok(previewActiveHtml.includes('data-thinking-streaming="true"'));
      assert.ok(previewActiveHtml.includes("Analyzing edge"));

      const previewSettledHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AssistantTurnProgressPreview, {
            item: {
              id: "tp-2",
              role: "assistant",
              ts: 1_700_000_000_000,
              thinking: "Done analyzing edge",
              thinkingStreaming: false,
              text: "Done",
            },
            isTurnActive: false,
          }),
        ),
      );
      assert.ok(previewSettledHtml.includes('data-turn-active="0"'));

      const streamingMdHtml = renderToStaticMarkup(
        React.createElement(RichMarkdown, {
          text: normalizeReasoningText("**Step 1****Step 2**\n\n```ts\nconst edge = 1;"),
          streaming: true,
        }),
      );
      assert.ok(streamingMdHtml.includes("<strong>Step 1</strong>") && streamingMdHtml.includes("<strong>Step 2</strong>"), "normalized reasoning headers must render cleanly");
      assert.ok(streamingMdHtml.includes("<pre") && streamingMdHtml.replace(/<[^>]+>/g, "").includes("const edge = 1;"), "streaming RichMarkdown must render unclosed code fences cleanly");
    } finally {
      assistantStore.set(prevAsst);
      assistantConfigStore.set(prevCfg);
      settingsStore.set(prevSettings);
    }

    // AssistantUnifiedModelPopover renders 默认 as active when effort is unset, and switches active state when explicit effort is configured
    const popUnsetHtml = renderToStaticMarkup(
      React.createElement(AssistantUnifiedModelPopover, {
        cfg: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4" }],
        } as never,
        harnesses: [],
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
        onSelectHttpEffort: () => {},
      }),
    );
    assert.ok(popUnsetHtml.includes('data-testid="ump-default-thinking-btn"'));
    assert.match(popUnsetHtml, /class="asst-effort-default-btn is-active"[^>]*data-testid="ump-default-thinking-btn"/, "unset effort must keep 默认 active instead of fabricating medium");
    assert.ok(popUnsetHtml.includes("默认"));

    const popExplicitHtml = renderToStaticMarkup(
      React.createElement(AssistantUnifiedModelPopover, {
        cfg: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4", effort: "high" }],
        } as never,
        harnesses: [],
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
        onSelectHttpEffort: () => {},
      }),
    );
    assert.match(popExplicitHtml, /class="asst-effort-default-btn"[^>]*data-testid="ump-default-thinking-btn"/, "explicit effort must deactivate 默认 button");
    assert.match(popExplicitHtml, /data-testid="ump-effort-high" class="effort-slider-stop is-active"/);
  });
});
