/**
 * Permanent P0 Mobile Real React Render & Interaction Suite (v0.3.46-beta.3 Track A):
 * - Compiles and genuinely renders `<InlineProseNoticeView />` (and `<NoticeBubble />`) plus
 *   `<MobileInlineExtras />` from `apps/mobile/src/components/notice.tsx` via `_tsxRenderHelper.mjs`
 *   in BOTH Light & Dark themes (pure compiled component rendering, zero source-regex inspection).
 * - Verifies 1:1 parity with Desktop's Natural Assistant Zero-Button-Bar contract:
 *   1. ZERO standalone `mobile-inline-controls-bar` capsule row; ZERO redundant `open_agent`
 *      (`去处理`) / `open_task` buttons when already covered by clickable anchors or `notice.agent`;
 *      ZERO visible `已同步 手机推送`刷屏 text (preserved in timestamp `accessibilityLabel`).
 *   2. ZERO forced `mobile-inline-fold-toggle` (`3 条参考` / `收起`); quiet `mobile-inline-action-ack`
 *      (`不再提醒`) lives directly inside `mobile-inline-meta` alongside `mobile-inline-meta-time`
 *      with `borderWidth === 0`, `backgroundColor === "transparent"`, and comfortable `hitSlop`.
 *   3. Tapping an `agent` inline anchor triggers silent `ackIncident(incidentKey, "app")`, while
 *      tapping a `channel_thread` anchor opens the source peek WITHOUT calling `ackIncident`.
 *   4. Anchor deduplication: `"终端 VOD开发 VOD开发 (Crosery 的 MacBook)"` renders as `"VOD开发"`
 *      with 0 redundant `"终端"` prefix and 0 parenthesized device tail.
 *   5. Direct inline light 2px left-border detail note (`mobile-inline-detail-list`) with 0 heavy
 *      card chrome, `alignItems === "flex-start"`, top-line dot (`marginTop === 6`), working jump
 *      callbacks without clicking expand, ack failure rollback + retry -> silent timestamp (ZERO
 *      `已收到，后续提醒已停止` clutter), zero raw ID leakage, zero emojis, zero sticky/absolute positioning.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem, Notice } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_TA_NOTICE_HOST__";
const MOCK_BUS_KEY = "__HP_MOBILE_TA_NOTICE_BUS__";

const host = createInteractiveReactHost();
const mockBus: {
  pushedRoutes: Array<{ pathname: string; params?: Record<string, string> }>;
  ackCalls: Array<{ key: string; channel: string }>;
  nextAckResult: { ok: boolean; error?: string };
} = {
  pushedRoutes: [],
  ackCalls: [],
  nextAckResult: { ok: true },
};

(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[MOCK_BUS_KEY] = mockBus;

installMobileTsxHooks({
  namespace: "hp-ta-notice",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-router": `
      export const router = {
        push(route) { globalThis.${MOCK_BUS_KEY}.pushedRoutes.push(route); },
        replace() {},
        back() {},
      };
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "../lib/assistant": `
      export async function ackIncident(key, channel) {
        globalThis.${MOCK_BUS_KEY}.ackCalls.push({ key, channel });
        return globalThis.${MOCK_BUS_KEY}.nextAckResult;
      }
    `,
    "../lib/store": `
      export function findAgent() { return undefined; }
      export function useSettings(sel) {
        const state = { textScale: 1 };
        return sel ? sel(state) : state;
      }
    `,
    "../lib/markdown": `export function fixCjkEmphasis(s) { return s; }`,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./chat": `export function mdStyles() { return { body: {} }; }`,
    "./md": `
      import { createElement } from "react";
      export function Md(props) { return createElement("Md", props, props?.children); }
    `,
    "./icons": `
      import { createElement } from "react";
      export function CuteIcon(props) { return createElement("CuteIcon", props); }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { InlineProseNoticeView, MobileInlineExtras, NoticeBubble } = await import(
  "../src/components/notice.tsx"
);

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FIXED_TS = Date.parse("2026-12-21T21:22:00+08:00");
const RAW_FEISHU_GROUP_ID = "feishu-group:oc_deadbeef1234";
const RAW_AGENT_KEY = "32bfdcc1f909/hc:t5bt";
const VOD_AGENT_KEY = "studio-mac/hc:vod01";

function findPathToNode(
  nodes: readonly (RenderedNode | string)[],
  pred: (n: RenderedNode) => boolean,
  trail: RenderedNode[] = [],
): RenderedNode[] | null {
  for (const item of nodes) {
    if (typeof item === "string" || !item || typeof item !== "object") continue;
    const nextTrail = [...trail, item];
    if (pred(item)) return nextTrail;
    if (Array.isArray(item.children)) {
      const found = findPathToNode(item.children, pred, nextTrail);
      if (found) return found;
    }
  }
  return null;
}

function assertMetaHitSlop(node: RenderedNode, label: string): void {
  const hs = node.props.hitSlop as { top?: number; bottom?: number; left?: number; right?: number } | undefined;
  assert.ok(
    hs && typeof hs === "object" && (hs.top ?? 0) >= 8 && (hs.bottom ?? 0) >= 8 && (hs.left ?? 0) >= 4 && (hs.right ?? 0) >= 4,
    `${label}: quiet meta link must define comfortable hitSlop >= {top:8,bottom:8,left:4,right:4} (got ${JSON.stringify(hs)})`,
  );
}

function buildNotice(acknowledged = false): Notice {
  return {
    id: "mob-ta-1",
    ts: FIXED_TS,
    kind: "blocked",
    title: "终端 封母盘原因分析 · 节点图更新",
    body: "[[anchor:a-mon]] 讲清房台码用处了，也更新了给同事看的节点图。",
    verdict: "decide",
    agent: RAW_AGENT_KEY,
    presentation: "inline_prose",
    triageTier: 2,
    urgent: true,
    incidentKey: "incident:mob-ta-cutover",
    dedupKey: "incident:mob-ta-cutover",
    acknowledged,
    deliveredChannels: ["phone_push", "desktop_notify"],
    anchors: [
      {
        id: "a-mon",
        label: "终端 VOD开发 VOD开发 (Crosery 的 MacBook)",
        channel: "terminal",
        targetKind: "agent",
        targetId: RAW_AGENT_KEY,
        status: "urgent",
      },
      {
        id: "a-wx",
        label: "微信 · 值班店长",
        channel: "wechat",
        targetKind: "channel_thread",
        targetId: "wx_store_mgr",
        status: "urgent",
        detail: "原会话：微信私聊 · 值班店长",
      },
    ],
    collapsibleDetails: [
      {
        id: "md-1",
        label: "房台码定位",
        summary: "扫码桌号绑定链路与双机房切换策略已全部核验通过，只差你确认是否立刻切流",
        status: "done",
        targetKind: "agent",
        targetId: RAW_AGENT_KEY,
      },
      {
        id: "md-2",
        label: "节点图核对",
        summary: "等待确认第二阶段切流安排",
        status: "waiting",
        targetKind: "task",
        targetId: "task-mob-node-graph",
      },
      {
        id: "md-3",
        label: "告警静默",
        summary: "确认后将自动停止后续重复提醒",
        status: "info",
      },
    ],
    actions: [
      {
        id: "act-ack",
        label: "知道了",
        kind: "ack",
        targetId: "incident:mob-ta-cutover",
        primary: true,
      },
      {
        id: "act-handle",
        label: "去处理",
        kind: "open_agent",
        targetId: RAW_AGENT_KEY,
      },
      {
        id: "act-reply",
        label: "回复飞书",
        kind: "reply_channel",
        channel: "feishu",
      },
    ],
  };
}

function buildItem(notice: Notice): AssistantItem {
  return {
    id: "item-mob-ta-1",
    ts: notice.ts,
    role: "notice",
    text: notice.body,
    notice,
  };
}

describe("P0 Track A Mobile UI: Real <InlineProseNoticeView /> & <MobileInlineExtras /> Zero Button Bar, Borderless Meta Links, Silent Anchor Jump Ack & Anchor Dedup", () => {
  test("renders zero controls bar, borderless meta-row fold & ack links, anchor dedup, silent jump auto-ack, 2px note list, and 100% opaque acked state in BOTH Light and Dark themes", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      mockBus.pushedRoutes = [];
      mockBus.ackCalls = [];
      mockBus.nextAckResult = { ok: false, error: "网络抖动，请重试" };

      const palette = makePalette(dark);
      const openedTasks: Array<string | undefined> = [];
      const prefills: string[] = [];

      const notice = buildNotice(false);
      const props = {
        item: buildItem(notice),
        notice,
        onOpenTask: (id?: string) => openedTasks.push(id),
        onPrefillReply: (prompt: string) => prefills.push(prompt),
      };

      // Verify NoticeBubble routes to InlineProseNoticeView with ZERO controls bar
      const bubbleTree = host.render(NoticeBubble, {
        item: props.item,
        onOpenTask: props.onOpenTask,
        onPrefillReply: props.onPrefillReply,
      });
      assert.equal(
        findNodes(bubbleTree, (n) => n.props.testID === "mobile-inline-controls-bar").length,
        0,
        `dark=${dark}: NoticeBubble must NOT mount legacy mobile-inline-controls-bar`,
      );
      assert.equal(
        findNodes(bubbleTree, (n) => n.props.testID === "mobile-inline-meta").length,
        1,
        `dark=${dark}: NoticeBubble must mount quiet mobile-inline-meta row`,
      );

      host.reset();
      host.setDark(dark);
      const tree = host.render(InlineProseNoticeView, props);
      const initialText = collectText(tree);

      assert.equal(EMOJI_RE.test(initialText), false, `dark=${dark}: rendered notice must contain 0 emojis`);
      assert.equal(/连接器|工具箱|配置/.test(initialText), false, `dark=${dark}: zero retired client copy`);
      assert.equal(initialText.includes("已同步 手机推送"), false, `dark=${dark}: must NOT spam '已同步 手机推送' in visible text`);
      assert.equal(initialText.includes("VOD开发 VOD开发"), false, `dark=${dark}: must deduplicate 'VOD开发 VOD开发'`);
      assert.equal(initialText.includes("Crosery 的 MacBook"), false, `dark=${dark}: must strip parenthesized device tail`);

      const stickyOrAbs = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return s.position === "sticky" || s.position === "absolute";
      });
      assert.equal(stickyOrAbs.length, 0, `dark=${dark}: rendered notice must never use sticky/absolute positioning`);

      // Zero controls bar, zero redundant open_agent button
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-inline-controls-bar").length, 0);
      assert.equal(
        findNodes(tree, (n) => n.props.testID === "mobile-inline-action-open_agent").length,
        0,
        `dark=${dark}: redundant open_agent ('去处理') button covered by inline anchor must NOT render`,
      );

      // Anchor label cleanly deduplicated & stripped of "终端" prefix
      const monAnchor = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-a-mon")[0];
      const wxAnchor = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-a-wx")[0];
      assert.ok(monAnchor && wxAnchor);
      assert.equal(collectText([monAnchor]).trim(), "VOD开发", `dark=${dark}: terminal anchor must render clean 'VOD开发'`);

      // Zero forced fold toggle; quiet ack link lives INSIDE mobile-inline-meta alongside timestamp
      const metaRow = findNodes(tree, (n) => n.props.testID === "mobile-inline-meta")[0];
      assert.ok(metaRow, `dark=${dark}: missing mobile-inline-meta`);
      const timeNode = findNodes([metaRow], (n) => n.props.testID === "mobile-inline-meta-time")[0];
      const ackBtn = findNodes([metaRow], (n) => n.props.testID === "mobile-inline-action-ack")[0];
      assert.ok(timeNode && ackBtn, `dark=${dark}: time & ack link must both sit inside mobile-inline-meta`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0, `dark=${dark}: zero forced fold toggles`);
      assert.equal(initialText.includes("条参考"), false, `dark=${dark}: must not render '条参考' toggle text`);
      assert.equal(initialText.includes("已收到，后续提醒已停止"), false, `dark=${dark}: must not render green acked clutter`);
      assert.match(
        String(timeNode.props.accessibilityLabel ?? ""),
        /已同步 手机推送 · 桌面通知/,
        `dark=${dark}: delivered channels must stay preserved on timestamp accessibilityLabel`,
      );
      assert.equal(collectText([ackBtn]).trim(), "不再提醒");

      const ackSt = flattenStyle(ackBtn.props.style);
      assert.equal(ackSt.borderWidth, 0, `dark=${dark}: ack link must have borderWidth === 0`);
      assert.equal(ackSt.backgroundColor, "transparent", `dark=${dark}: ack link must have transparent background`);
      assertMetaHitSlop(ackBtn, `dark=${dark} ack`);

      // 1) Tapping channel_thread anchor opens peek ONLY (0 ackIncident calls!)
      (wxAnchor.props.onPress as () => void)();
      const peekTree = host.render(InlineProseNoticeView, props);
      assert.equal(findNodes(peekTree, (n) => n.props.testID === "mobile-inline-anchor-peek").length, 1);
      assert.equal(mockBus.ackCalls.length, 0, `dark=${dark}: channel_thread peek tap must NOT trigger ackIncident`);
      // Close peek
      const wxAnchor2 = findNodes(peekTree, (n) => n.props.testID === "mobile-inline-anchor-a-wx")[0];
      (wxAnchor2!.props.onPress as () => void)();

      // 2) Tapping agent anchor navigates AND silently calls ackIncident!
      const monAnchor2 = findNodes(peekTree, (n) => n.props.testID === "mobile-inline-anchor-a-mon")[0];
      (monAnchor2!.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, RAW_AGENT_KEY);
      assert.equal(mockBus.ackCalls.length, 1, `dark=${dark}: agent anchor tap must silently trigger ackIncident`);
      assert.equal(mockBus.ackCalls[0]?.key, "incident:mob-ta-cutover");

      // 3) Direct inline 2px left-border detail note (0 tap-to-expand required) -> 0 heavy card box, alignItems: flex-start, top-line dot marginTop: 6
      mockBus.ackCalls = [];
      const freshTree = host.render(InlineProseNoticeView, props);
      const detailNote = findNodes(freshTree, (n) => n.props.testID === "mobile-inline-detail-list")[0];
      assert.ok(detailNote, `dark=${dark}: useful detail list must render directly inline without tapping expand`);
      const noteStyle = flattenStyle(detailNote.props.style);
      assert.equal(noteStyle.borderLeftWidth, 2, `dark=${dark}: detail note must have 2px left line`);
      assert.equal(noteStyle.borderTopWidth, 0);
      assert.equal(noteStyle.borderRightWidth, 0);
      assert.equal(noteStyle.borderBottomWidth, 0);
      assert.equal(noteStyle.backgroundColor, "transparent");

      const rows = findNodes([detailNote], (n) => n.props.testID === "mobile-inline-detail-row");
      assert.equal(rows.length, 3);
      assert.equal(flattenStyle(rows[0]!.props.style).alignItems, "flex-start");
      const dots = findNodes([detailNote], (n) => n.props.testID === "mobile-inline-detail-dot");
      assert.equal(dots.length, 3);
      assert.equal(flattenStyle(dots[0]!.props.style).marginTop, 6);

      const jumpAgentRow = findNodes([detailNote], (n) => n.props.testID === "mobile-inline-detail-jump-md-1")[0]!;
      const jumpTaskRow = findNodes([detailNote], (n) => n.props.testID === "mobile-inline-detail-jump-md-2")[0]!;
      (jumpAgentRow.props.onPress as () => void)();
      (jumpTaskRow.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, RAW_AGENT_KEY);
      assert.deepEqual(openedTasks, ["task-mob-node-graph"]);

      // 4) Interactive ack failure -> retry -> quiet silent timestamp inside mobile-inline-meta (0 green clutter)
      mockBus.ackCalls = [];
      const ackBtnFail = findNodes(freshTree, (n) => n.props.testID === "mobile-inline-action-ack")[0]!;
      await (ackBtnFail.props.onPress as () => Promise<void>)();
      const errTree = host.render(InlineProseNoticeView, props);
      assert.match(collectText(findNodes(errTree, (n) => n.props.testID === "mobile-inline-ack-error")), /网络抖动/);
      assert.equal(findNodes(errTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);

      // Explicit secondary reply_channel action still works
      const replyBtn = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-reply_channel")[0]!;
      (replyBtn.props.onPress as () => void)();
      assert.ok(prefills.some((p) => p.includes("飞书")));

      mockBus.nextAckResult = { ok: true };
      const ackBtnRetry = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-ack")[0]!;
      await (ackBtnRetry.props.onPress as () => Promise<void>)();
      assert.equal(mockBus.ackCalls.length, 2);

      const ackedNotice = buildNotice(true);
      const ackedTree = host.render(InlineProseNoticeView, {
        ...props,
        item: buildItem(ackedNotice),
        notice: ackedNotice,
      });
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-open_agent").length, 0);
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);
      const ackedMeta = findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-meta")[0];
      assert.ok(ackedMeta, `dark=${dark}: acknowledged notice still renders quiet timestamp meta row`);
      assert.match(collectText([ackedMeta]).trim(), /^\d{2}:\d{2}$/, `dark=${dark}: acknowledged meta row must be timestamp-only`);
      assert.equal(collectText(ackedTree).includes("已收到，后续提醒已停止"), false, `dark=${dark}: must not render 已收到，后续提醒已停止`);
      assert.ok(palette.mint.length > 0);
    }
  });

  test("sanitizes raw internal IDs and deduplicates redundant navigation buttons across InlineProseNoticeView & MobileInlineExtras while preserving raw routing", () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      mockBus.pushedRoutes = [];
      mockBus.ackCalls = [];
      mockBus.nextAckResult = { ok: true };
      const openedAgents: string[] = [];
      const openedTasks: Array<string | undefined> = [];

      const rawNotice: Notice = {
        id: "mob-raw-1",
        ts: FIXED_TS,
        kind: "blocked",
        title: RAW_AGENT_KEY,
        body: `收到 ${RAW_FEISHU_GROUP_ID} 催办，已转交 ${RAW_AGENT_KEY} 排查。`,
        verdict: "decide",
        agent: RAW_AGENT_KEY,
        presentation: "inline_prose",
        triageTier: 1,
        origin: {
          channel: "feishu",
          chatType: "group",
          sender: RAW_FEISHU_GROUP_ID,
          threadId: RAW_FEISHU_GROUP_ID,
        },
        collapsibleDetails: [
          {
            id: "rd-1",
            label: RAW_FEISHU_GROUP_ID,
            summary: `关联执行会话 ${RAW_AGENT_KEY}`,
            status: "waiting",
            targetKind: "agent",
            targetId: RAW_AGENT_KEY,
          },
        ],
        actions: [
          { id: "ra-1", label: "去处理", kind: "open_agent", targetId: RAW_AGENT_KEY },
        ],
      };

      const nProps = { item: buildItem(rawNotice), notice: rawNotice };
      const tree = host.render(InlineProseNoticeView, nProps);

      // Redundant open_agent covered by notice.agent is silenced; detail list renders directly inline (0 fold toggle)
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-inline-action-open_agent").length, 0);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);

      const originAnchor = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-origin")[0]!;
      const agentAnchor = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-agent")[0]!;
      (originAnchor.props.onPress as () => void)();

      const openTree = host.render(InlineProseNoticeView, nProps);
      assert.equal(findNodes(openTree, (n) => n.props.testID === "mobile-inline-anchor-peek").length, 1);
      const rendered = collectText(openTree);
      assert.equal(rendered.includes("oc_deadbeef1234"), false);
      assert.equal(rendered.includes("feishu-group:"), false);
      assert.equal(rendered.includes("32bfdcc1f909/hc:"), false);
      assert.equal(rendered.includes("hc:t5bt"), false);
      assert.match(rendered, /飞书群聊/);
      assert.match(rendered, /Agent 会话/);

      (agentAnchor.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, RAW_AGENT_KEY);

      // MobileInlineExtras parity check: zero controls bar, zero fold toggle, direct inline details, anchor dedup & raw routing
      host.reset();
      host.setDark(dark);
      const exProps = {
        anchors: [
          {
            id: "ex-raw",
            label: RAW_FEISHU_GROUP_ID,
            channel: "feishu" as const,
            targetKind: "channel_thread" as const,
            targetId: RAW_FEISHU_GROUP_ID,
            status: "waiting" as const,
          },
          {
            id: "ex-vod",
            label: "终端 VOD开发 VOD开发 (Crosery 的 MacBook)",
            channel: "terminal" as const,
            targetKind: "agent" as const,
            targetId: VOD_AGENT_KEY,
            status: "waiting" as const,
          },
        ],
        collapsibleDetails: [
          {
            id: "ex-m1",
            label: RAW_AGENT_KEY,
            summary: `来源 ${RAW_FEISHU_GROUP_ID}`,
            status: "done" as const,
            targetKind: "agent" as const,
            targetId: RAW_AGENT_KEY,
          },
        ],
        actions: [
          { id: "ex-dup-open", label: "去处理", kind: "open_agent" as const, targetId: VOD_AGENT_KEY },
          { id: "ex-open", label: "看任务", kind: "open_task" as const, targetId: "task-rel-1" },
        ],
        incidentKey: "incident:mob-ex-1",
        acknowledged: false,
        onOpenAgent: (k: string) => openedAgents.push(k),
        onOpenTask: (id?: string) => openedTasks.push(id),
      };

      const exTree = host.render(MobileInlineExtras, exProps);
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-controls-bar").length, 0);
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-action-open_agent").length, 0);
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);

      const exAnchor = findNodes(exTree, (n) => n.props.testID === "mobile-inline-anchor-ex-raw")[0]!;
      const exVodAnchor = findNodes(exTree, (n) => n.props.testID === "mobile-inline-anchor-ex-vod")[0]!;
      const exTask = findNodes(exTree, (n) => n.props.testID === "mobile-inline-action-open_task")[0]!;
      assert.equal(collectText([exVodAnchor]).trim(), "VOD开发");

      (exAnchor.props.onPress as () => void)();
      const exOpen = host.render(MobileInlineExtras, exProps);
      const exText = collectText(exOpen);
      assert.equal(exText.includes("oc_deadbeef1234"), false);
      assert.equal(exText.includes("feishu-group:"), false);
      assert.equal(exText.includes("32bfdcc1f909/hc:"), false);
      assert.match(exText, /飞书群聊/);
      assert.match(exText, /Agent 会话/);
      assert.equal(EMOJI_RE.test(exText), false);
      assert.equal(mockBus.ackCalls.length, 0, `dark=${dark}: MobileInlineExtras channel_thread tap must not ack`);

      const exJump = findNodes(exOpen, (n) => n.props.testID === "mobile-inline-detail-jump-ex-m1")[0]!;
      (exJump.props.onPress as () => void)();
      assert.deepEqual(openedAgents, [RAW_AGENT_KEY]);
      assert.equal(mockBus.ackCalls.at(-1)?.key, "incident:mob-ex-1");

      (exTask.props.onPress as () => void)();
      assert.deepEqual(openedTasks, ["task-rel-1"]);
    }
  });
});
