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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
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
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ProjectOverviewStrip } = await import("../src/components/ProjectBotDrawer.tsx");
const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover.tsx");
const { SidebarBotsBlock } = await import("../src/shell/SidebarBotsBlock.tsx");
const { closeDeletedFileTabsInShell, requestClosePane } = await import("../src/shell/ShellWork.tsx");
const {
  closeTabPane,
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
const { liveStore, settingsStore } = await import("../src/lib/store.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "../src");

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), "utf8");
}

describe("v0.3.47-beta.1 Part 1: Pane close clipping, split guards, hostd kill & cross-agent delete", () => {
  test("shell.css guarantees .v3-act-close never clips across pane widths and --ts font scales", () => {
    const css = readSrc("styles/shell.css");
    assert.match(css, /@container\s+panehead\s*\(\s*max-width:\s*880px\s*\)\s*\{[\s\S]*?\.v3-pane-tool-btn\s*>\s*span\s*\{\s*display:\s*none;/);
    for (const bp of [880, 700, 580, 480, 420, 360, 300, 210, 130]) {
      assert.match(css, new RegExp(`@container\\s+panehead\\s*\\(\\s*max-width:\\s*${bp}px\\s*\\)`), `missing @container panehead ${bp}px`);
    }
    assert.match(css, /\.v3-pane-head\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    assert.match(css, /\.v3-pane-actions\s*\{[^}]*flex-shrink:\s*0;/s);
    assert.match(css, /\.v3-act-close\s*\{[^}]*flex-shrink:\s*0;/s);
    assert.match(css, /@container\s+panehead\s*\(\s*max-width:\s*880px\s*\)/, "panehead 880px collapse query must cover 681-780px gap");
  });

  test("ShellWork requestClosePane ignores stale paneId, mixed split closes only target leaf, and killLiveAgent uses hostd RPC", () => {
    const swSrc = readSrc("shell/ShellWork.tsx");
    assert.match(swSrc, /onClosedSpace=\{\(\)\s*=>\s*closeTabPane\(tabId,\s*leaf\.id\)\}/, "AiBrowserTabPane must close only its leaf");
    assert.equal(/onClosedSpace=\{\(\)\s*=>\s*closeTab\(tabId\)\}/.test(swSrc), false);
    assert.equal(/localTermKill/.test(swSrc), false, "killLiveAgent must not bypass hostd with localTermKill");
    assert.match(swSrc, /rpcCall\(agent\.deviceId,\s*"terminal\.kill",\s*\{\s*agent:\s*agent\.key\s*\}\)/);

    const prevShell = shellStore.get();
    try {
      shellStore.set({ ...prevShell, tabs: [], active: null, activeBySpace: {}, selectedSpace: "sp-close" });
      openAgentTab("dev-1/hc:a1", { spaceKey: "sp-close" });
      const tab = shellStore.get().tabs[0]!;
      const firstLeaf = tabLeaves(tab)[0]!;

      // Stale paneId must NEVER close the single remaining leaf/tab
      requestClosePane(tab.id, "stale-pane-id-does-not-exist");
      assert.equal(shellStore.get().tabs.length, 1, "stale paneId must not close remaining tab");

      // Mixed split: agent + ai-browser -> closing ai-browser leaf preserves agent leaf
      splitTabPane(tab.id, firstLeaf.id, "right", {
        kind: "ai-browser",
        hostId: "dev-1",
        spaceId: "bs-1",
        title: "AI 浏览器",
      });
      const splitTab = shellStore.get().tabs.find((t) => t.id === tab.id)!;
      const leaves = tabLeaves(splitTab);
      assert.equal(leaves.length, 2);
      const aiLeaf = leaves.find((l) => l.content.kind === "ai-browser")!;
      closeTabPane(tab.id, aiLeaf.id);

      const afterClose = shellStore.get().tabs.find((t) => t.id === tab.id);
      assert.ok(afterClose, "sibling tab must stay alive after closing split ai-browser leaf");
      assert.deepEqual(tabLeaves(afterClose).map((l) => l.content.kind), ["agent"]);
    } finally {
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

  test("ShellSidebar passes spaces to closeTabsForSpace and mounts SidebarBotsBlock", () => {
    const sbSrc = readSrc("shell/ShellSidebar.tsx");
    assert.match(sbSrc, /closeTabsForSpace[\s\S]*spacesMap/);
    assert.match(sbSrc, /<SidebarBotsBlock\s+collapsed=\{collapsed\}\s*\/>/);

    const appSrc = readSrc("App.tsx");
    assert.match(appSrc, /<ProjectBotDrawer\s*\/>/);
    assert.match(appSrc, /<BotActivityPanel\s*\/>/);
  });
});

describe("v0.3.47-beta.1 Part 2: Multi-bot UX, zero empty strip, exact room contract & fallbacks", () => {
  test("ProjectOverviewStrip returns empty markup when 0 projects exist and renders cleanly with zero internal jargon when seeded", () => {
    const drawerSrc = readSrc("components/ProjectBotDrawer.tsx");
    const proxySrc = readSrc("components/AssistantProjectProxyCard.tsx");
    for (const forbidden of ["60 秒零模型消耗", "跨项目硬隔离", "需求对齐 6 要素", "临时密钥授权"]) {
      assert.equal(drawerSrc.includes(forbidden), false, `ProjectBotDrawer must not include "${forbidden}"`);
      assert.equal(proxySrc.includes(forbidden), false, `AssistantProjectProxyCard must not include "${forbidden}"`);
    }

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

      projectBotStore.set({
        ...prevBotState,
        overview: {
          generatedAt: Date.now(),
          llmCalls: 0,
          activeProjectId: "bot-alpha",
          totalProjects: 1,
          totals: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [{
            bot: {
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
            },
            counts: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 0, canceled: 0 },
            totalItems: 3,
            latestUpdatedAt: 2,
          }],
        },
      });
      const htmlSeeded = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.ok(htmlSeeded.includes('data-testid="project-overview-strip"'));
      assert.ok(htmlSeeded.includes("asst-project-overview-strip"));
      assert.ok(htmlSeeded.includes("工作中 2"));

      const sidebarHtml = renderToStaticMarkup(React.createElement(SidebarBotsBlock, { collapsed: false }));
      assert.ok(sidebarHtml.includes('data-testid="sidebar-bots-block"'));
      assert.ok(sidebarHtml.includes("网关推进"));
      assert.ok(sidebarHtml.includes('data-testid="sidebar-bot-needs-you-bot-alpha"'));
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
  test("AssistantView guards smooth scroll, unifies threshold, streams thinking & prose stably, and portals popovers via overlayStore", () => {
    const avSrc = readSrc("views/AssistantView.tsx");
    const cssSrc = readSrc("styles/assistant-call.css");
    const umpSrc = readSrc("components/AssistantUnifiedModelPopover.tsx");

    assert.match(avSrc, /SMOOTH_SCROLL_SETTLE_MS[\s\S]*programmaticScrollDepth\s*\+=\s*1[\s\S]*scrollend/);
    assert.equal(/scrollHeight\s*-\s*scroller\.scrollTop\s*-\s*scroller\.clientHeight\s*>\s*2/.test(avSrc), false, "ResizeObserver must use isNearScrollBottom (72px threshold)");
    assert.match(avSrc, /setShowJumpToLatest\(!isNearScrollBottom\(/);
    assert.match(avSrc, /renderThinkingBody=\{\(text\)\s*=>\s*\([\s\S]*?streaming=\{effectiveActive\}/);
    assert.match(avSrc, /splitStableMarkdownPrefix/);
    assert.match(avSrc, /className="asst-prose-stable"/);
    assert.match(avSrc, /className="asst-prose-tail"/);
    assert.match(avSrc, /createPortal\(/);
    assert.match(avSrc, /overlayStore\.set\(\(p\)\s*=>\s*\(\{\s*open:\s*p\.open\s*\+\s*1\s*\}\)\)/);
    assert.match(avSrc, /pocket:close-popovers/);

    // No fabricated "medium" default when unset
    assert.equal(/effectiveCurrentThinking\s*\|\|\s*"medium"/.test(avSrc), false);
    assert.equal(/currentPaneRawEffort\s*\|\|\s*"medium"/.test(umpSrc), false);
    assert.match(cssSrc, /\.v3-ump-search-input\s*\{[^}]*appearance:\s*none;/s);
    assert.equal(cssSrc.includes("#10B981"), false, "assistant-call.css must use var(--mint-text) instead of hardcoded #10B981");

    // Viewport clamping math for portaled popovers
    const clampedRight = computeAnchoredPopoverBox({ left: 1180, top: 720, bottom: 748, width: 120 }, 476, 1280, 800);
    assert.ok(clampedRight.left >= 8 && clampedRight.left + clampedRight.maxWidth <= 1272);
    const clampedNarrow = computeAnchoredPopoverBox({ left: 4, top: 640, bottom: 668, width: 100 }, 476, 360, 700);
    assert.ok(clampedNarrow.left >= 8 && clampedNarrow.left + clampedNarrow.maxWidth <= 352);

    // AssistantUnifiedModelPopover renders 默认 button when effort is supported
    const popHtml = renderToStaticMarkup(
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
    assert.ok(popHtml.includes('data-testid="ump-default-thinking-btn"'));
    assert.ok(popHtml.includes("默认"));
  });
});
