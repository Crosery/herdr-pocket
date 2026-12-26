import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, type ChatRow } from "../src/lib/chatFold.ts";
import { invalidateCachedSession, setCachedSessionEvents } from "../src/lib/sessionEventsCache.ts";
import { agentTitle as desktopAgentTitle, liveStore, stripActionRequiredPrefix } from "../src/lib/store.ts";
import { agentTitle as mobileAgentTitle, stripActionRequiredPrefix as mobileStripActionRequiredPrefix } from "../../mobile/src/lib/format.ts";
import { shellStore } from "../src/shell/shellStore.ts";
import type { SplitNode } from "../src/shell/splitTree.ts";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_p35_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_p35_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@xterm/xterm" || specifier.startsWith("@xterm/addon-")) {
      return { url: `xterm-stub:${specifier}`, shortCircuit: true };
    }
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `monaco-stub:${specifier}`, shortCircuit: true };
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
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
        shortCircuit: true,
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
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
        shortCircuit: true,
      };
    }
    if (url.startsWith("xterm-stub:")) {
      return {
        format: "module",
        source: "export class Terminal {}; export class FitAddon {}; export class ImageAddon {}; export class Unicode11Addon {}; export class WebglAddon {};",
        shortCircuit: true,
      };
    }
    if (url.startsWith("monaco-stub:")) {
      return { format: "module", source: "export default {}; export const editor = {};", shortCircuit: true };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ChatTurnRail, extractChatTurnRailItems } = await import("../src/components/ChatTurnRail.tsx");
const { AgentDetailPanel } = await import("../src/views/AgentsView.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeAgent(overrides: Partial<Agent> & { key: string }): Agent {
  const [deviceId = "dev-1", tail = "hc:a1"] = overrides.key.split("/");
  const localId = tail.split(":").at(-1) ?? "a1";
  return {
    deviceId,
    localId,
    source: "hc",
    harness: "codex",
    status: "idle",
    statusSince: 1_000,
    updatedAt: 2_000,
    isShell: false,
    ...overrides,
  };
}

function makePeerMessageJson(id: string, from: string, text: string): string {
  return JSON.stringify({
    type: "peer_message",
    id,
    from,
    text,
    replyVia: "hrp agents reply <id> <text>",
  });
}

function makePeerReplyJson(replyTo: string, from: string, text: string): string {
  return JSON.stringify({
    type: "peer_reply",
    replyTo,
    from,
    text,
    note: "Peer reply delivered automatically; do NOT call hrp agents reply on a peer_reply.",
  });
}

describe("Phase 3.5-B: ChatTurnRail HRP ticks, independent counting & response summary", () => {
  test("counts human turns independently from HRP collab ticks so 2 user turns + 11 HRP messages stay 1/2 轮 and 2/2 轮", () => {
    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", ts: 1_000, session: "s1", text: "第一轮人工指令：排查状态栏与刻度条" },
      { kind: "assistant_message", id: "a1", ts: 1_200, session: "s1", text: "已定位问题根因。", partial: false },
    ];
    for (let i = 1; i <= 11; i += 1) {
      const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      const isReply = i % 2 === 0;
      events.push({
        kind: "user_message",
        id: `p-${i}`,
        ts: 2_000 + i * 200,
        session: "s1",
        text: isReply
          ? makePeerReplyJson(`req-${i}`, "dev-1/hc:t5rx", `协作回执 #${i}`)
          : makePeerMessageJson(uuid, "dev-1/hc:t5rw", `协作派发 #${i}`),
      });
      events.push({
        kind: "assistant_message",
        id: `pa-${i}`,
        ts: 2_050 + i * 200,
        session: "s1",
        text: `已收到第 ${i} 条协作`,
        partial: false,
      });
    }
    events.push({ kind: "user_message", id: "u2", ts: 10_000, session: "s1", text: "第二轮人工指令：跑全量门禁" });
    events.push({ kind: "assistant_message", id: "a2", ts: 10_300, session: "s1", text: "所有门禁全部通过。", partial: false });

    const rows = foldConvEvents(events, "standard");
    const items = extractChatTurnRailItems(rows);
    assert.equal(items.length, 13, "all 2 user + 11 peer rows remain addressable");

    const userItems = items.filter((item) => item.kind === "user");
    const peerItems = items.filter((item) => item.kind === "peer");
    assert.equal(userItems.length, 2);
    assert.equal(peerItems.length, 11);

    assert.equal(userItems[0]?.label, "第 1 轮");
    assert.equal(userItems[0]?.index, 1);
    assert.equal(userItems[0]?.turnNumber, 1);
    assert.equal(userItems[0]?.totalInKind, 2);
    assert.equal(userItems[0]?.counterText, "1/2 轮");

    assert.equal(userItems[1]?.label, "第 2 轮");
    assert.equal(userItems[1]?.index, 2);
    assert.equal(userItems[1]?.turnNumber, 2);
    assert.equal(userItems[1]?.totalInKind, 2);
    assert.equal(userItems[1]?.counterText, "2/2 轮");

    assert.equal(peerItems[0]?.index, 1);
    assert.equal(peerItems[0]?.turnNumber, 1);
    assert.equal(peerItems[0]?.totalInKind, 11);
    assert.equal(peerItems[0]?.counterText, "协作 1/11");
    assert.equal(peerItems[0]?.isPeerReply, false);
    assert.match(peerItems[0]?.label ?? "", /协作 · t5rw/);

    assert.equal(peerItems[1]?.index, 2);
    assert.equal(peerItems[1]?.counterText, "协作 2/11");
    assert.equal(peerItems[1]?.isPeerReply, true);
    assert.match(peerItems[1]?.label ?? "", /HRP 回复 · t5rx/);

    assert.equal(peerItems[10]?.index, 11);
    assert.equal(peerItems[10]?.counterText, "协作 11/11");
  });

  test("resolves friendly peer titles, split-pane side hints, and reply labels when agents + origin + splitRoot are provided", () => {
    const originAgent = makeAgent({ key: "dev-1/hc:main", title: "Orchestrator" });
    const rightPeer = makeAgent({ key: "dev-1/hc:t5rw", title: "Run Phase 1 UI audit" });
    const bottomPeer = makeAgent({ key: "dev-1/hc:t5rx", title: "Action Required | Fix audit regressions" });
    const agentsMap: Record<string, Agent[]> = { "dev-1": [originAgent, rightPeer, bottomPeer] };
    const flatAgents: readonly Agent[] = [originAgent, rightPeer, bottomPeer];

    const splitRoot: SplitNode = {
      type: "split",
      id: "root-row",
      axis: "row",
      ratios: [0.5, 0.5],
      children: [
        {
          type: "split",
          id: "left-col",
          axis: "col",
          ratios: [0.5, 0.5],
          children: [
            { type: "leaf", id: "pane-origin", content: { kind: "agent", agentKey: originAgent.key, mode: "chat" } },
            { type: "leaf", id: "pane-bottom", content: { kind: "agent", agentKey: bottomPeer.key, mode: "chat" } },
          ],
        },
        { type: "leaf", id: "pane-right", content: { kind: "agent", agentKey: rightPeer.key, mode: "chat" } },
      ],
    };

    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", ts: 1_000, session: "s2", text: "启动双轨验证" },
      {
        kind: "user_message",
        id: "p1",
        ts: 1_500,
        session: "s2",
        text: makePeerMessageJson("11111111-2222-4333-8444-555555555555", rightPeer.key, "请先核对右侧分屏渲染"),
      },
      {
        kind: "user_message",
        id: "p2",
        ts: 2_000,
        session: "s2",
        text: makePeerReplyJson("req-99", bottomPeer.key, "已完成修复并复测通过"),
      },
      { kind: "user_message", id: "u2", ts: 3_000, session: "s2", text: "汇总结果" },
    ];
    const rows = foldConvEvents(events, "standard");

    for (const agentsInput of [agentsMap, flatAgents] as const) {
      const items = extractChatTurnRailItems(rows, {
        agents: agentsInput,
        origin: originAgent.key,
        splitRoot,
      });
      assert.equal(items.length, 4);
      assert.equal(items[0]?.label, "第 1 轮");
      assert.equal(items[0]?.counterText, "1/2 轮");
      assert.equal(items[1]?.label, "协作 · Run Phase 1 UI audit（右侧）");
      assert.equal(items[1]?.isPeerReply, false);
      assert.equal(items[1]?.counterText, "协作 1/2");
      assert.equal(items[2]?.label, "HRP 回复 · Fix audit regressions（下方）");
      assert.equal(items[2]?.isPeerReply, true);
      assert.equal(items[2]?.counterText, "协作 2/2");
      assert.equal(items[3]?.label, "第 2 轮");
      assert.equal(items[3]?.counterText, "2/2 轮");
      assert.doesNotMatch(items[1]?.label ?? "", /\bt5rw\b/);
      assert.doesNotMatch(items[2]?.label ?? "", /\bt5rx\b/);
    }

    // Real compiled ChatTurnRail component rendering assertion
    const html = renderToStaticMarkup(
      createElement(ChatTurnRail, {
        rows,
        scrollRef: { current: null },
        agents: agentsMap,
        origin: originAgent.key,
        splitRoot,
      }),
    );
    assert.match(html, /data-testid="chat-turn-rail"/);
    assert.match(html, /data-turn-kind="user"/);
    assert.match(html, /data-turn-counter="1\/2 轮"/);
    assert.match(html, /data-turn-counter="2\/2 轮"/);
    assert.match(html, /class="chat-turn-tick kind-peer"/);
    assert.match(html, /class="chat-turn-tick kind-peer is-reply"/);
    assert.match(html, /aria-label="跳转到协作 · Run Phase 1 UI audit（右侧）：请先核对右侧分屏渲染"/);
    assert.match(html, /aria-label="跳转到HRP 回复 · Fix audit regressions（下方）：已完成修复并复测通过"/);
  });

  test("summarizeTurnResponse scans past mid-turn HRP rows for user turns while stopping at peer/user for peer rows", () => {
    const rows: ChatRow[] = [
      { kind: "user", id: "u-1", ts: 1_000, text: "帮我完成完整修复并验证", attachedLines: [], attachedCount: 0 },
      {
        kind: "activity_group",
        id: "ag-1",
        ts: 1_100,
        endTs: 1_200,
        tools: [
          { id: "t1", callId: "c1", name: "read", category: "read", input: {}, summary: "read", ts: 1_100, running: false, isError: false },
          { id: "t2", callId: "c2", name: "edit", category: "edit", input: {}, summary: "edit", ts: 1_150, running: false, isError: false },
        ],
        thoughts: [],
        notes: [],
        entries: [],
        running: false,
        failedCount: 0,
        headline: "2 步",
        detailLine: "",
        series: [],
      },
      {
        kind: "peer",
        id: "p-mid-1",
        ts: 1_300,
        session: "s3",
        peer: { id: "peer_message:1", alias: "t5rw", sender: { agent: "dev-1/hc:t5rw" } },
        messages: [{ id: "peer_message:1", text: "插队同步：左栏样式已核对" }],
      },
      {
        kind: "tool",
        id: "t-mid",
        ts: 1_400,
        step: { id: "t3", callId: "c3", name: "run", category: "run", input: {}, summary: "test", ts: 1_400, running: false, isError: false },
      },
      {
        kind: "peer",
        id: "p-mid-2",
        ts: 1_500,
        session: "s3",
        peer: { id: "peer_reply:1", alias: "t5rx", isReply: true, sender: { agent: "dev-1/hc:t5rx" } },
        messages: [{ id: "peer_reply:1", text: "插队回复：构建通过" }],
      },
      { kind: "assistant", id: "a-final", ts: 1_800, text: "最终答复：所有 3.5 修复与回归均已绿灯通过。" },
      { kind: "user", id: "u-2", ts: 2_000, text: "仅工具步骤的下一轮", attachedLines: [], attachedCount: 0 },
      {
        kind: "tool",
        id: "t-u2-1",
        ts: 2_100,
        step: { id: "t4", callId: "c4", name: "read", category: "read", input: {}, summary: "read", ts: 2_100, running: false, isError: false },
      },
      {
        kind: "peer",
        id: "p-u2-mid",
        ts: 2_200,
        session: "s3",
        peer: { id: "peer_message:2", alias: "t5rw", sender: { agent: "dev-1/hc:t5rw" } },
        messages: [{ id: "peer_message:2", text: "继续跑检查" }],
      },
      {
        kind: "tool",
        id: "t-u2-2",
        ts: 2_300,
        step: { id: "t5", callId: "c5", name: "run", category: "run", input: {}, summary: "run", ts: 2_300, running: false, isError: false },
      },
    ];

    const items = extractChatTurnRailItems(rows);
    assert.equal(items.length, 5);
    assert.equal(items[0]?.kind, "user");
    assert.match(items[0]?.responsePreview ?? "", /最终答复：所有 3\.5 修复与回归均已绿灯通过。/);

    // Peer rows still stop cleanly at the next peer/user boundary
    assert.equal(items[1]?.kind, "peer");
    assert.equal(items[1]?.responsePreview, "执行了 1 项工具步骤");
    assert.equal(items[2]?.kind, "peer");
    assert.match(items[2]?.responsePreview ?? "", /最终答复：所有 3\.5 修复与回归均已绿灯通过。/);

    // User turn with only tools split across a mid-turn peer message sums all tools across the turn
    assert.equal(items[3]?.kind, "user");
    assert.equal(items[3]?.responsePreview, "执行了 2 项工具步骤");
  });

  test("AgentDetailPanel wires live agents, origin, splitRoot into ChatTurnRail and uses stripped agentTitle in composer", () => {
    const prevLive = liveStore.get();
    const prevShell = shellStore.get();
    const originAgent = makeAgent({
      key: "dev-1/hc:p35-origin",
      sessionKey: "sess-p35-origin",
      title: "Action Required | 主控工作台",
      status: "blocked",
    });
    const peerAgent = makeAgent({
      key: "dev-1/hc:p35-peer",
      sessionKey: "sess-p35-peer",
      title: "Run Phase 1 UI audit",
    });
    const splitRoot: SplitNode = {
      type: "split",
      id: "p35-split",
      axis: "row",
      ratios: [0.5, 0.5],
      children: [
        { type: "leaf", id: "leaf-l", content: { kind: "agent", agentKey: originAgent.key, mode: "chat" } },
        { type: "leaf", id: "leaf-r", content: { kind: "agent", agentKey: peerAgent.key, mode: "chat" } },
      ],
    };

    liveStore.set({
      ...prevLive,
      agents: { ...prevLive.agents, "dev-1": [originAgent, peerAgent] },
    });
    shellStore.set({
      ...prevShell,
      active: "tab-p35-split",
      tabs: [
        ...prevShell.tabs,
        {
          id: "tab-p35-split",
          kind: "agent",
          agentKey: originAgent.key,
          mode: "chat",
          split: { root: splitRoot, focusedPaneId: "leaf-l" },
        },
      ],
    });
    setCachedSessionEvents(
      originAgent.key,
      originAgent.sessionKey!,
      [
        { id: "ev-u1", session: originAgent.sessionKey!, ts: 1_000, kind: "user_message", text: "第一轮检查" },
        {
          id: "ev-p1",
          session: originAgent.sessionKey!,
          ts: 1_200,
          kind: "user_message",
          text: makePeerMessageJson("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", peerAgent.key, "右侧巡检已完成"),
        },
        { id: "ev-a1", session: originAgent.sessionKey!, ts: 1_400, kind: "assistant_message", text: "已汇总右侧结果。", partial: false },
        { id: "ev-u2", session: originAgent.sessionKey!, ts: 2_000, kind: "user_message", text: "第二轮收口" },
      ],
      null,
    );

    try {
      const html = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: originAgent, mode: "chat", visible: true })),
      );
      assert.match(html, /data-testid="chat-turn-rail"/);
      assert.match(html, /aria-label="跳转到协作 · Run Phase 1 UI audit（右侧）：右侧巡检已完成"/);
      assert.match(html, /data-turn-counter="2\/2 轮"/);
      assert.doesNotMatch(html, /Action Required \| 主控工作台/);
    } finally {
      invalidateCachedSession(originAgent.key, originAgent.sessionKey!);
      liveStore.set(prevLive);
      shellStore.set(prevShell);
    }
  });
});

describe("Phase 3.5-B: Gentle Action Required title prefix stripping (Desktop + Mobile)", () => {
  test("strips transient Action Required prefixes across cases/separators while falling back safely and keeping blocked status", () => {
    const blockedAgent = makeAgent({
      key: "dev-1/hc:codex-blocked",
      harness: "codex",
      status: "blocked",
      title: "Action Required | Review release checklist",
    });
    assert.equal(desktopAgentTitle(blockedAgent), "Review release checklist");
    assert.equal(mobileAgentTitle(blockedAgent), "Review release checklist");
    assert.equal(blockedAgent.status, "blocked", "blocked status indicator must remain untouched");

    const colonAgent = makeAgent({
      key: "dev-1/hc:codex-colon",
      harness: "codex",
      title: "  action required:   Approve git push  ",
    });
    assert.equal(desktopAgentTitle(colonAgent), "Approve git push");
    assert.equal(mobileAgentTitle(colonAgent), "Approve git push");

    const fullWidthAgent = makeAgent({
      key: "dev-1/hc:codex-fw",
      harness: "codex",
      title: "ACTION REQUIRED｜修复左栏吸顶",
    });
    assert.equal(desktopAgentTitle(fullWidthAgent), "修复左栏吸顶");
    assert.equal(mobileAgentTitle(fullWidthAgent), "修复左栏吸顶");

    // Empty remainder falls back safely without blanking out the title
    const emptyRemainderWithHarness = makeAgent({
      key: "dev-1/hc:codex-empty",
      harness: "codex",
      title: "Action Required |   ",
      cwd: "/workspace/demo-repo",
    });
    assert.equal(desktopAgentTitle(emptyRemainderWithHarness), "codex");
    assert.equal(mobileAgentTitle(emptyRemainderWithHarness), "demo-repo");

    const emptyRemainderNoHarness = makeAgent({
      key: "dev-1/hc:no-harness",
      harness: "",
      title: "Action Required:  ",
    });
    assert.equal(desktopAgentTitle(emptyRemainderNoHarness), "Action Required:");
    assert.equal(mobileAgentTitle(emptyRemainderNoHarness), "Action Required:");

    // Mid-string mention is NOT stripped
    const midMention = makeAgent({
      key: "dev-1/hc:mid",
      title: "Fix Action Required | banner spacing",
    });
    assert.equal(desktopAgentTitle(midMention), "Fix Action Required | banner spacing");
    assert.equal(mobileAgentTitle(midMention), "Fix Action Required | banner spacing");

    // Direct helper parity between desktop and mobile
    assert.equal(stripActionRequiredPrefix("Action Required | Task A"), "Task A");
    assert.equal(mobileStripActionRequiredPrefix("Action Required | Task A"), "Task A");
    assert.equal(stripActionRequiredPrefix("Action Required: "), undefined);
    assert.equal(mobileStripActionRequiredPrefix("Action Required: "), undefined);
  });
});

describe("Phase 3.5-B: CSS contract for sticky sidebar agent group headers and 2-line turn rail tooltip", () => {
  test("chat-tools.css styles compact peer ticks and allows 2-line prompt preview", () => {
    const chatCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
    assert.match(chatCss, /\.chat-turn-tick\.kind-peer::after\s*\{[^}]*width:\s*5px;/);
    assert.match(chatCss, /\.chat-turn-preview-prompt\s*\{[^}]*-webkit-line-clamp:\s*2;/);
  });

  test("shell.css configures sticky opaque group headers and scroll-padding-top for .v3-block-agents without :has()", () => {
    const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
    assert.match(shellCss, /\.v3-block-agents\s+\.v3-block-body\s*\{[^}]*scroll-padding-top:\s*32px;/);
    assert.match(
      shellCss,
      /\.v3-block-agents\s+\.v3-group-head\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*background:\s*var\(--v3-sidebar-bg,\s*var\(--surface\)\);/,
    );
    assert.doesNotMatch(shellCss, /\.v3-block-agents[^}]*:has\(/);
  });
});
