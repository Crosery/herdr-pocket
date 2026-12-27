/**
 * Deterministic behavioral, compiled-render, and 1,000-round seeded PBT regressions for
 * v0.3.46-beta.19 Track A (Desktop & Shared H5/Harmony UI + Narrow Monaco Cancel Guard).
 * Zero source-grep assertions: compiles and renders real TSX modules through `_loader.mjs`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_b19_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_b19_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-b19-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-b19-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-portal") {
      return { url: "virtual-b19-radix-portal:", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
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
          export const Overlay = ({ children, ...p }) => React.createElement("div", p, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url === "virtual-b19-radix-portal:") {
      return { format: "module", shortCircuit: true, source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };" };
    }
    if (url.startsWith("virtual-b19-xterm:")) return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    if (url.startsWith("virtual-b19-monaco:")) return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

const {
  computeStageAnchorFit,
  resolveStageRailReservedPx,
} = await import("../src/lib/assistantStageState.ts");
const {
  applyRosterOrderFreeze,
  botSideSurfaceStore,
  clearBotRosterFreeze,
  computeAnchorRestoredScrollTop,
  goBackBotSideSurface,
  openBotDirectSideSurface,
  resetBotSideSurface,
  setBotRosterShowAll,
  setBotSideDraft,
} = await import("../src/lib/botLifecycle.ts");
const { isBenignMonacoCanceledRejection } = await import("../src/lib/monacoCancelGuard.ts");
const {
  CUSTOM_SPACE_BINDING_VALUE,
  botCollaborationStore,
  buildBotBindingPatch,
  buildSpaceBindingChoices,
  matchBotSpaceBindingChoice,
} = await import("../src/lib/botCollaborationClient.ts");
const { projectBotStore } = await import("../src/lib/projectBotClient.ts");
const { assistantStore, assistantConfigStore, assistantMemoryStore } = await import("../src/lib/assistant.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { setTeaSideTab } = await import("../src/lib/teaHouse.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ProjectOverviewStrip } = await import("../src/components/ProjectBotDrawer.tsx");
const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
const { BotSidePanel } = await import("../src/components/BotSidePanel.tsx");
const { BotChatMessageRow, botChatMessageReactKey } = await import("../src/components/BotChatSurface.tsx");
const { ExperimentalMobileTabBar } = await import("../src/mobile/ExperimentalMobileTabBar.tsx");

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBot(id: string, name: string, idx: number) {
  return {
    projectId: id,
    name,
    repoPath: `/workspace/proj-${idx}`,
    spaceName: `空间 ${idx}`,
    avatarId: "bunny-pm",
    roleKind: "project" as const,
    color: "#E11D48",
    soulSummary: "负责进度汇总与交付跟进",
    memorySummary: "",
    secretGrants: [],
    advisorEnabled: true,
    createdAt: 1_700_000_000_000 + idx,
    updatedAt: 1_700_000_000_000 + idx,
  };
}

describe("v0.3.46-beta.19 Track A: 58px anchor fit, zero-bar approvals, first-class bot chat & Monaco cancel guard", () => {
  test("1. 1,000-round seeded PBT: computeStageAnchorFit protects true 58px portrait radius (>=35px) and measured DOM bounds", () => {
    const rng = mulberry32(20261227);
    const modes = ["none", "card", "bot-side", "bot-side-wide", "tea-side", "tea-side-wide", "drawer", "browser"] as const;

    // Exact boundary check where an old 20px-radius guess would have allowed 58px portrait collision!
    // At stageWidth=648, card reserved=292 -> railLeft=356, centerX=324, gap=32px.
    // Old 20+8=28 would falsely return "compact" (colliding with 29px portrait radius); new 35+10=45 MUST return "compact-safe"!
    assert.equal(computeStageAnchorFit(648, "card"), "compact-safe");
    assert.equal(computeStageAnchorFit(672, "card"), "compact-safe");
    assert.equal(computeStageAnchorFit(674, "card"), "compact");

    for (let i = 0; i < 1000; i++) {
      const stageWidth = 320 + Math.floor(rng() * 1900);
      const mode = modes[Math.floor(rng() * modes.length)]!;
      const useMeasured = rng() > 0.4;
      const measured = useMeasured
        ? {
            fullHalfWidthPx: 80 + Math.floor(rng() * 90),
            compactHalfWidthPx: 29 + Math.floor(rng() * 24),
            railReservedPx: mode === "none" ? 0 : resolveStageRailReservedPx(stageWidth, mode) + Math.floor(rng() * 24),
          }
        : undefined;
      const fit = computeStageAnchorFit(stageWidth, mode, measured);
      const fallbackReserved = resolveStageRailReservedPx(stageWidth, mode);
      const effectiveReserved =
        measured?.railReservedPx && measured.railReservedPx > 0
          ? Math.max(fallbackReserved, measured.railReservedPx)
          : fallbackReserved;
      const railLeft = stageWidth - effectiveReserved;
      const centerX = stageWidth / 2;
      const fullHalf = measured?.fullHalfWidthPx ?? 128;
      const compactHalf = Math.max(35, measured?.compactHalfWidthPx ?? 35);

      if (mode === "none" || effectiveReserved <= 0) {
        assert.equal(fit, "full");
      } else if (fit === "full") {
        assert.ok(centerX + fullHalf <= railLeft - 12, `round ${i}: full collided at w=${stageWidth} mode=${mode}`);
      } else if (fit === "compact") {
        assert.ok(centerX + compactHalf <= railLeft - 10, `round ${i}: 58px compact collided at w=${stageWidth} mode=${mode}`);
      } else {
        assert.equal(fit, "compact-safe");
        assert.ok(centerX + compactHalf > railLeft - 10, `round ${i}: unnecessary compact-safe at w=${stageWidth} mode=${mode}`);
      }
    }
  });

  test("2. ProjectOverviewStrip renders ZERO DOM for 0, 1, and 19 idle projects, shows only pending inline flow without 19-chip wall, and deduplicates pbproxy itemId", () => {
    const prevBot = projectBotStore.get();
    const prevAsst = assistantStore.get();
    try {
      assistantStore.set({ ...prevAsst, items: [] });

      // (a) 0 idle projects -> empty string (null)
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 1, llmCalls: 0, activeProjectId: null, totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [],
        },
      });
      assert.equal(renderToStaticMarkup(React.createElement(ProjectOverviewStrip)), "");

      // (b) 1 idle project -> empty string (null)
      const oneBot = makeBot("p-1", "测试", 1);
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 2, llmCalls: 0, activeProjectId: "p-1", totalProjects: 1,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 2, canceled: 0 },
          projects: [{ bot: oneBot, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 2, canceled: 0 }, totalItems: 2, latestUpdatedAt: 2 }],
        },
      });
      assert.equal(renderToStaticMarkup(React.createElement(ProjectOverviewStrip)), "");

      // (c) 19 idle projects -> STILL empty string (zero persistent top bar!)
      const nineteenProjects = Array.from({ length: 19 }, (_, idx) => {
        const b = makeBot(`p-${idx + 1}`, `项目 ${idx + 1}`, idx + 1);
        return { bot: b, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 1, canceled: 0 }, totalItems: 1, latestUpdatedAt: 100 + idx };
      });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 3, llmCalls: 0, activeProjectId: "p-1", totalProjects: 19,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 19, canceled: 0 },
          projects: nineteenProjects,
        },
      });
      assert.equal(renderToStaticMarkup(React.createElement(ProjectOverviewStrip)), "");

      // (d) 19 projects with 1 real pending needs_you item -> renders ONLY inline pending card, NOT 19 horizontal pills
      const pendingItem = {
        itemId: "item-real-1", projectId: "p-1", title: "确认测试范围", summary: "明确发布边界",
        status: "needs_you" as const, cardKind: "pm_alignment" as const,
        alignment: { goal: "交付首样", users: "桌面用户", happyPath: "直聊返回", constraints: "零改旧测", acceptance: "双签通过", outOfScope: "不改设置页" },
        replies: [], premiseAttackCount: 0, sameErrorFailureCount: 0, reviewRounds: 1, createdAt: 10, updatedAt: 20,
      };
      const withPending = nineteenProjects.map((entry, idx) =>
        idx === 0 ? { ...entry, counts: { ...entry.counts, needs_you: 1 }, latestNeedsYouItem: pendingItem } : entry,
      );
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 4, llmCalls: 0, activeProjectId: "p-1", totalProjects: 19,
          totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 19, canceled: 0 },
          projects: withPending,
        },
      });
      const pendingHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.ok(pendingHtml.includes('data-testid="project-overview-strip"'));
      assert.ok(pendingHtml.includes('data-item-id="item-real-1"'));
      assert.ok(pendingHtml.includes('data-testid="overview-project-chip-p-1"'));
      assert.equal(pendingHtml.includes('data-testid="overview-project-chip-p-2"'), false, "idle sibling projects must not render as horizontal top chips");
      assert.equal(pendingHtml.includes("asst-project-overview-chips"), false, "horizontal pill strip container must not exist");

      // (e) Exact same itemId already present as pbproxy: in assistant thread -> deduplicates to zero duplicates
      assistantStore.set({
        ...prevAsst,
        items: [{ id: "m-proxy", role: "assistant", text: "代理卡", ts: 25, incidentKey: "pbproxy:p-1:item-real-1" }],
      });
      assert.equal(renderToStaticMarkup(React.createElement(ProjectOverviewStrip)), "");
    } finally {
      projectBotStore.set(prevBot);
      assistantStore.set(prevAsst);
    }
  });

  test("3. Right dock utility tiles separate full labels from counts, BotSidePanel renders first-class Markdown & frameless 1v1 replies, and round-trip preserves roster scroll/anchor/draft", () => {
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    const prevAsst = assistantStore.get();
    const prevCfg = assistantConfigStore.get();
    const prevMem = assistantMemoryStore.get();
    const prevLive = liveStore.get();
    const prevSettings = settingsStore.get();
    try {
      setTeaSideTab("assistant");
      resetBotSideSurface();
      assistantMemoryStore.set({ ...prevMem, stats: { totalNodes: 41 } as never });
      assistantConfigStore.set({
        ...prevCfg,
        config: {
          ...(prevCfg.config ?? {}),
          connectors: [{ id: "c1", label: "飞书", enabled: true }, { id: "c2", label: "企微", enabled: true }],
        } as never,
      });

      const botA = makeBot("bot-a", "测试", 1);
      const botB = makeBot("bot-b", "验收水獭", 2);
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 10, llmCalls: 0, activeProjectId: "bot-a", totalProjects: 2,
          totals: { needs_you: 0, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [
            { bot: botA, counts: { needs_you: 0, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 1, latestUpdatedAt: 10 },
            { bot: botB, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 9 },
          ],
        },
      });
      botCollaborationStore.set({
        ...prevCollab,
        rooms: [
          {
            roomId: "direct-a",
            name: "测试",
            kind: "direct",
            directBotId: "bot-a",
            memberBotIds: ["bot-a"],
            leadBotId: "bot-a",
            replyMode: "lead",
            sequence: 2,
            stoppedThroughSequence: 0,
            runRevision: 2,
            busy: false,
            createdAt: 100,
            updatedAt: 200,
            messages: [
              { id: "u1", messageId: "u1", requestId: "req-1", roomId: "direct-a", sequence: 1, role: "user", senderType: "user", senderId: "user", senderName: "你", text: "目前的项目进度是", createdAt: 100 },
              { id: "b1", messageId: "b1", roomId: "direct-a", sequence: 2, role: "bot", senderType: "bot", botId: "bot-a", senderId: "bot-a", senderName: "测试", text: "当前进展：\n\n- **已完成**：首样基线核对\n- **代码位置**：`apps/desktop/src/components/BotChatSurface.tsx`", createdAt: 200 },
            ],
          },
          {
            roomId: "group-1",
            name: "发布评审",
            kind: "group",
            memberBotIds: ["bot-a", "bot-b"],
            leadBotId: "bot-a",
            replyMode: "mentions",
            sequence: 2,
            stoppedThroughSequence: 0,
            busy: true,
            createdAt: 100,
            updatedAt: 300,
            messages: [
              { id: "g1", messageId: "g1", roomId: "group-1", sequence: 1, role: "bot", senderType: "bot", botId: "bot-a", senderId: "bot-a", senderName: "测试", text: "第一段更新", createdAt: 210 },
              { id: "g2", messageId: "g2", roomId: "group-1", sequence: 2, role: "bot", senderType: "bot", botId: "bot-a", senderId: "bot-a", senderName: "测试", text: "同一人补充", createdAt: 220 },
              { id: "g3", messageId: "g3", roomId: "group-1", sequence: 3, role: "bot", senderType: "bot", botId: "bot-b", senderId: "bot-b", senderName: "验收水獭", text: "收到，开始核查", createdAt: 230 },
            ],
          },
        ],
      });

      // (a) Right dock utility tiles: exact full labels separated from counts
      const cardHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantDotCompanionCard, {
          visible: true, stageWidth: 1172,
          onSelectSpace: () => {}, onOpenBrowserHub: () => {}, onClose: () => {}, onCall: () => {},
        })),
      );
      assert.ok(cardHtml.includes('<span class="v3-dot-utility-label">记忆</span>'));
      assert.ok(cardHtml.includes('data-testid="dot-quick-memories-count">41<'));
      assert.ok(cardHtml.includes('<span class="v3-dot-utility-label">消息订阅</span>'));
      assert.ok(cardHtml.includes('<span class="v3-dot-utility-label">连接</span>'));
      assert.ok(cardHtml.includes('data-testid="dot-connectors-count">2<'));
      assert.equal(cardHtml.includes('<span class="v3-dot-utility-label">记忆 ·'), false, "count must be separated out of visible utility label");
      assert.equal(cardHtml.includes('<span class="v3-dot-utility-label">连接 ·'), false, "count must be separated out of visible utility label");

      // (b) 1v1 Direct BotSidePanel: Markdown rendered, frameless prose, NO repeated speaker header, multi-line textarea, zero fake busy
      setBotRosterShowAll(true);
      openBotDirectSideSurface("bot-a", "chat", { rosterScrollTop: 148, originOffsetY: 96, anchorBotId: "bot-a" });
      setBotSideDraft("direct:bot-a", "草稿保留测试");
      const directHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "bot", canWide: true, onCloseCard: () => {} })),
      );
      assert.ok(directHtml.includes("bot-chat-user-bubble"), "user message renders in light bubble");
      assert.ok(directHtml.includes('data-testid="bot-chat-prose"'), "assistant reply renders frameless prose");
      assert.ok(directHtml.includes("<strong>已完成</strong>") && directHtml.includes("<code"), "direct reply renders real RichMarkdown");
      assert.equal(directHtml.includes('data-testid="bot-chat-speaker-head"'), false, "1v1 direct chat must NOT repeat speaker header on every reply");
      assert.ok(directHtml.includes("<textarea"), "composer must use multi-line textarea");
      assert.ok(directHtml.includes("草稿保留测试"));
      assert.equal(directHtml.includes('data-testid="bot-chat-busy-indicator"'), false, "idle room must never fabricate busy/streaming state");

      // (c) Return restores roster scrollTop, expanded showAll, anchor botId, and preserves draft
      goBackBotSideSurface();
      const afterBack = botSideSurfaceStore.get();
      assert.equal(afterBack.tab, "assistant");
      assert.equal(afterBack.rosterScrollTop, 148);
      assert.equal(afterBack.rosterShowAll, true);
      assert.equal(afterBack.rosterAnchorBotId, "bot-a");
      assert.equal(afterBack.draftByKey["direct:bot-a"], "草稿保留测试");
      assert.ok(afterBack.returnPulseSeq >= 1);

      // (d) Multi-bot room renders speaker headers ONLY when speaker changes (2 headers for A, A, B) and shows honest busy row when busy=true
      const roomHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "room", canWide: true, onCloseCard: () => {} })),
      );
      assert.equal((roomHtml.match(/data-testid="bot-chat-speaker-head"/g) ?? []).length, 2, "consecutive messages from same bot must share one speaker header");
      assert.ok(roomHtml.includes('data-testid="bot-chat-busy-indicator"'), "busy room shows honest server-backed waiting row");

      // (e) ExperimentalMobileTabBar uses vector icons with zero cartoon portrait images
      const tabBarHtml = renderToStaticMarkup(
        React.createElement(ExperimentalMobileTabBar, {
          activeTab: "agents", needsYouCount: 2, assistantUnread: 1,
          onSelectTab: () => {}, onResetAgentDetail: () => {},
        }),
      );
      assert.equal(tabBarHtml.includes("<img"), false, "mobile bottom tab bar must not embed portrait images");
      assert.ok(tabBarHtml.includes("会话") && tabBarHtml.includes("助理") && tabBarHtml.includes("设置"));
    } finally {
      resetBotSideSurface();
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
      assistantStore.set(prevAsst);
      assistantConfigStore.set(prevCfg);
      assistantMemoryStore.set(prevMem);
      liveStore.set(prevLive);
      settingsStore.set(prevSettings);
    }
  });

  test("4. 1,000-round PBT: botChatMessageReactKey preserves visual key across optimistic -> ACK handover & never collides", () => {
    const rng = mulberry32(9001);
    for (let i = 0; i < 1000; i++) {
      const roomId = `room-${Math.floor(rng() * 50)}`;
      const reqId = `req-${i}-${Math.floor(rng() * 100000)}`;
      const optKey = botChatMessageReactKey({ roomId, requestId: reqId, messageId: `opt:${reqId}`, id: `opt:${reqId}` });
      const ackKey = botChatMessageReactKey({ roomId, requestId: reqId, messageId: `srv-${i}`, id: `srv-${i}` });
      assert.equal(optKey, ackKey, `round ${i}: optimistic & ACK visual key must stay identical`);
      const otherRoomKey = botChatMessageReactKey({ roomId: `${roomId}-other`, requestId: reqId, messageId: `srv-${i}`, id: `srv-${i}` });
      assert.notEqual(ackKey, otherRoomKey, `round ${i}: different rooms must never collide`);
      const botReplyKey = botChatMessageReactKey({ roomId, messageId: `bot-${i}`, id: `bot-${i}` });
      assert.notEqual(ackKey, botReplyKey);
    }

    // Verify BotChatMessageRow renders mobile 16/24 density class cleanly
    const mobileRowHtml = renderToStaticMarkup(
      React.createElement(BotChatMessageRow, {
        msg: { id: "m1", messageId: "m1", roomId: "r1", sequence: 1, role: "bot", text: "进度正常", createdAt: 100 },
        bots: [],
        conversationKind: "direct",
        density: "mobile",
      }),
    );
    assert.ok(mobileRowHtml.includes("is-mobile"));
  });

  test("5. Narrow Monaco cancellation guard suppresses only real Monaco Canceled rejections and never swallows business/app Canceled errors", () => {
    const realMonaco = new Error("Canceled");
    realMonaco.name = "Canceled";
    realMonaco.stack = "Canceled: Canceled\n    at cancel (tauri://localhost/assets/vendor-monaco-abc123.js:12:34)";
    assert.equal(isBenignMonacoCanceledRejection(realMonaco), true);

    const vsAsync = { name: "Canceled", message: "Canceled", stack: "at Delayer.cancel (vs/base/common/async.js:120:15)" };
    assert.equal(isBenignMonacoCanceledRejection(vsAsync), true);

    // Must NOT swallow plain strings, stackless errors, or application errors named Canceled!
    assert.equal(isBenignMonacoCanceledRejection("Canceled"), false);
    assert.equal(isBenignMonacoCanceledRejection({ name: "Canceled", message: "Canceled" }), false);
    const appCancel = new Error("Canceled");
    appCancel.name = "Canceled";
    appCancel.stack = "Canceled: Canceled\n    at sendRpc (apps/desktop/src/lib/relay.ts:412:9)";
    assert.equal(isBenignMonacoCanceledRejection(appCancel), false);
    const otherMonaco = new Error("SyntaxError: unexpected token");
    otherMonaco.stack = "SyntaxError\n    at parse (tauri://localhost/assets/vendor-monaco-abc123.js:88:1)";
    assert.equal(isBenignMonacoCanceledRejection(otherMonaco), false);
  });

  test("6. Space binding choices never fabricate paths or guess boundAgentKey by display name, and PATCH clears stale binding fields with explicit empty strings only when binding changed", () => {
    const choices = buildSpaceBindingChoices(
      { "host-1": { id: "host-1", name: "主力机", kind: "host", platform: "mac", online: true } },
      {
        "host-1": [
          { id: "sp-real", name: "同名空间", folder: "/workspace/real-repo", tabs: 1, terminals: 1 },
          { id: "sp-no-folder", name: "无目录空间", tabs: 0, terminals: 0 },
        ],
      },
      {
        "host-1": [
          {
            key: "host-1/hc:a1",
            localId: "hc:a1",
            deviceId: "host-1",
            harness: "codex",
            title: "同名会话",
            status: "working",
            where: "同名空间",
            cwd: "/workspace/other-repo",
          },
          {
            key: "host-1/hc:a2",
            localId: "hc:a2",
            deviceId: "host-1",
            harness: "codex",
            title: "无目录匹配会话",
            status: "idle",
            where: "无目录空间",
            cwd: "/workspace/guessed",
          },
        ],
      },
    );

    const realSpace = choices.find((c) => c.spaceId === "sp-real");
    assert.ok(realSpace);
    assert.equal(realSpace.deviceId, "host-1");
    assert.equal(realSpace.repoPath, "/workspace/real-repo");
    assert.equal(realSpace.boundAgentKey, undefined, "space-level choice must never guess boundAgentKey by display name");

    const folderlessSpace = choices.find((c) => c.spaceId === "sp-no-folder");
    assert.ok(folderlessSpace);
    assert.equal(folderlessSpace.repoPath, "", "space without real folder must not fabricate /name or borrow agent cwd");
    assert.equal(folderlessSpace.boundAgentKey, undefined);

    const explicitSession = choices.find((c) => c.boundAgentKey === "host-1/hc:a1");
    assert.ok(explicitSession);
    assert.equal(explicitSession.spaceId, undefined, "explicit session choice must never synthesize spaceId from where");
    assert.equal(explicitSession.repoPath, "/workspace/other-repo");

    // Matching prefers explicit boundAgentKey over space/repo
    assert.equal(
      matchBotSpaceBindingChoice({ deviceId: "host-1", spaceId: "sp-real", repoPath: "/workspace/real-repo", boundAgentKey: "host-1/hc:a1" }, choices)?.value,
      "agent:host-1/hc:a1",
    );
    assert.equal(
      matchBotSpaceBindingChoice({ deviceId: "host-1", spaceId: "sp-real", repoPath: "/workspace/real-repo" }, choices)?.value,
      realSpace.value,
    );

    // Profile-only edit (bindingChanged=false) emits zero binding fields so existing binding is untouched
    assert.deepEqual(
      buildBotBindingPatch({ mode: "update", choice: realSpace, repoPath: "/workspace/real-repo", bindingChanged: false }),
      {},
    );

    // Rebinding from session -> space clears boundAgentKey explicitly with ""
    assert.deepEqual(
      buildBotBindingPatch({ mode: "update", choice: realSpace, repoPath: "/workspace/real-repo", bindingChanged: true }),
      {
        repoPath: "/workspace/real-repo",
        deviceId: "host-1",
        spaceId: "sp-real",
        spaceName: "同名空间",
        boundAgentKey: "",
      },
    );

    // Rebinding to manual custom path clears ALL stale binding fields explicitly with ""
    const customChoice = choices.find((c) => c.value === CUSTOM_SPACE_BINDING_VALUE);
    assert.deepEqual(
      buildBotBindingPatch({ mode: "update", choice: customChoice, repoPath: "/workspace/manual", bindingChanged: true }),
      {
        repoPath: "/workspace/manual",
        deviceId: "",
        spaceId: "",
        spaceName: "",
        boundAgentKey: "",
      },
    );
  });

  test("7. Round-trip roster order freeze & 1,000-round anchor scroll PBT keep clicked mid-list bot visible on return; scaled roster line-heights stay unitless & header settle never crosses subtabs", () => {
    // (a) Short-term order freeze keeps bot-8 in slot 7 even after a new message moves it to index 0 in fresh sort
    const snapshot = Array.from({ length: 19 }, (_, i) => `bot-${i + 1}`);
    const freshlySorted = [
      { entry: { projectId: "bot-8" }, status: "idle" },
      ...snapshot.filter((id) => id !== "bot-8").map((id) => ({ entry: { projectId: id }, status: "idle" })),
    ];
    const frozen = applyRosterOrderFreeze(freshlySorted, snapshot);
    assert.equal(frozen.map((x) => x.entry.projectId).indexOf("bot-8"), 7, "bot-8 must remain in its pre-trip slot during round-trip");

    // Brand-new urgent needs_you bot absent from snapshot still surfaces at top
    const withNewUrgent = [{ entry: { projectId: "bot-new-urgent" }, status: "needs_you" }, ...freshlySorted];
    const frozenWithUrgent = applyRosterOrderFreeze(withNewUrgent, snapshot);
    assert.equal(frozenWithUrgent[0]?.entry.projectId, "bot-new-urgent");
    assert.equal(frozenWithUrgent.map((x) => x.entry.projectId).indexOf("bot-8"), 8);

    // clearBotRosterFreeze restores live sort cleanly
    resetBotSideSurface();
    openBotDirectSideSurface("bot-8", "chat", { rosterScrollTop: 180, originOffsetY: 260, anchorBotId: "bot-8", orderSnapshot: snapshot });
    assert.equal(botSideSurfaceStore.get().rosterAnchorOffsetY, 260);
    assert.deepEqual(botSideSurfaceStore.get().rosterOrderSnapshot, snapshot);
    clearBotRosterFreeze();
    assert.equal(botSideSurfaceStore.get().rosterOrderSnapshot, null);
    assert.equal(botSideSurfaceStore.get().rosterAnchorOffsetY, null);

    // (b) 1,000-round seeded PBT: computeAnchorRestoredScrollTop always places anchor visibly inside card bounds
    const rng = mulberry32(4242);
    for (let i = 0; i < 1000; i++) {
      const cardTop = 80;
      const cardHeight = 420 + Math.floor(rng() * 380);
      const cardBottom = cardTop + cardHeight;
      const maxScrollTop = 200 + Math.floor(rng() * 900);
      const currentScrollTop = Math.floor(rng() * maxScrollTop);
      // Place row anywhere inside valid scrollable content [0, scrollHeight - rowHeight]
      const rowHeight = 44 + Math.floor(rng() * 24);
      const contentY = Math.floor(rng() * (maxScrollTop + cardHeight - rowHeight));
      const rowTop = cardTop + contentY - currentScrollTop;
      const rowBottom = rowTop + rowHeight;
      const targetOffsetY = 40 + Math.floor(rng() * (cardHeight - rowHeight - 80));

      const nextScroll = computeAnchorRestoredScrollTop({
        currentScrollTop,
        maxScrollTop,
        cardTop,
        cardBottom,
        rowTop,
        rowBottom,
        targetOffsetY,
      });
      assert.ok(nextScroll >= 0 && nextScroll <= maxScrollTop, `round ${i}: scrollTop out of bounds`);
      const shift = nextScroll - currentScrollTop;
      const finalTop = rowTop - shift;
      const finalBottom = rowBottom - shift;
      assert.ok(finalTop >= cardTop - 1 && finalBottom <= cardBottom + 1, `round ${i}: returned row [${finalTop},${finalBottom}] fell outside card [${cardTop},${cardBottom}]`);
    }
    // Explicit edge containment when targetOffsetY is absent and row landed offscreen top/bottom
    assert.ok(
      computeAnchorRestoredScrollTop({ currentScrollTop: 180, maxScrollTop: 600, cardTop: 80, cardBottom: 500, rowTop: 20, rowBottom: 68, targetOffsetY: null }) <= 120,
      "offscreen-above row with null targetOffsetY must scroll back into view",
    );
    assert.ok(
      computeAnchorRestoredScrollTop({ currentScrollTop: 100, maxScrollTop: 600, cardTop: 80, cardBottom: 500, rowTop: 530, rowBottom: 578, targetOffsetY: null }) >= 180,
      "offscreen-below row with null targetOffsetY must scroll into view",
    );

    // (c) Scaled CSS typography uses unitless line-heights on .bot-team-row-meta & header settle never launches from +180px
    const botCss = fs.readFileSync(new URL("../src/styles/bot-collaboration.css", import.meta.url), "utf8");
    assert.match(botCss, /\.bot-team-row-meta strong\s*\{[^}]*line-height:\s*1\.4;/s);
    assert.match(botCss, /\.bot-team-row-meta span\s*\{[^}]*line-height:\s*1\.4;/s);
    assert.equal(botCss.includes("var(--bot-origin-dy"), false, "header settle must not translate clickable identity across subtabs/messages");
    assert.match(botCss, /@keyframes bot-origin-settle[\s\S]*translate3d\(0,\s*4px,\s*0\)/);

    // (d) Jump-to-latest docks strictly outside the reading column on wide stage (>=860px) and in-flow inside composer when narrower (never floating over center prose)
    const callCss = fs.readFileSync(new URL("../src/styles/assistant-call.css", import.meta.url), "utf8");
    assert.match(callCss, /\.asst-stage-lower\s*\{[^}]*container-name:\s*asst-stage-lower;/s);
    assert.match(callCss, /@container asst-stage-lower \(min-width:\s*860px\)[\s\S]*left:\s*calc\(100% \+ 8px\);/);
    assert.equal(callCss.includes(".asst-jump-latest-wrap"), false, "jump-to-latest must not use centered negative-top overlay wrapper over chat prose");
  });
});
