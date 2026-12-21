/**
 * Permanent P0 Mobile Real React Render & Interaction Suite (v0.3.46-beta.2 Track 14):
 * - Compiles and genuinely renders `<InlineProseNoticeView />` (and `<NoticeBubble />`) plus
 *   `<MobileInlineExtras />` from `apps/mobile/src/components/notice.tsx` via `_tsxRenderHelper.mjs`
 *   in BOTH Light & Dark themes (pure compiled component rendering, zero source-regex inspection).
 * - Verifies:
 *   1. Unified horizontal pill strip (`mobile-inline-controls-bar`) combining capsule
 *      `展开明细（N 项）` toggle and rounded-full `去处理` / `知道了` / `回复` action pills with
 *      semantic `MaterialCommunityIcons` (`check` / `arrow-top-right` / `reply`) and soft-tinted
 *      primary capsule tokens (`p.accentContainer` + `p.accentBorder` + `p.accentText`).
 *   2. Interactive expand/collapse of the structured rounded bordered detail card
 *      (`mobile-inline-detail-list`) with hairline dividers, aligned status dots, readable rows,
 *      and `直达` jump callbacks.
 *   3. Interactive Ack-Stop flow (failure preserves button & renders error; retry success renders
 *      muted-mint `已收到，后续提醒已停止` capsule pill and calmer footer metadata).
 *   4. Zero emojis, zero `sticky`/`absolute` positioning, and zero retired client copy.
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
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_T14_NOTICE_HOST__";
const MOCK_BUS_KEY = "__HP_MOBILE_T14_NOTICE_BUS__";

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
  namespace: "hp-t14-notice",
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
const FIXED_TS = Date.parse("2026-12-21T14:55:00+08:00");

function buildNotice(acknowledged = false): Notice {
  return {
    id: "mob-t14-1",
    ts: FIXED_TS,
    kind: "blocked",
    title: "终端 Monitor · 节点图更新",
    body: "[[anchor:a-mon]] 讲清房台码用处了，也更新了给同事看的节点图。",
    verdict: "decide",
    agent: "mac-studio/hc:monitor",
    presentation: "inline_prose",
    triageTier: 2,
    urgent: true,
    incidentKey: "incident:mob-t14-cutover",
    dedupKey: "incident:mob-t14-cutover",
    acknowledged,
    deliveredChannels: ["phone_push", "desktop_notify"],
    anchors: [
      {
        id: "a-mon",
        label: "终端 Monitor",
        channel: "terminal",
        targetKind: "agent",
        targetId: "mac-studio/hc:monitor",
        status: "urgent",
      },
    ],
    collapsibleDetails: [
      {
        id: "md-1",
        label: "房台码定位",
        summary: "扫码桌号绑定链路已核验通过",
        status: "done",
        targetKind: "agent",
        targetId: "mac-studio/hc:monitor",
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
        targetId: "incident:mob-t14-cutover",
        primary: true,
      },
      {
        id: "act-handle",
        label: "去处理",
        kind: "open_agent",
        targetId: "mac-studio/hc:monitor",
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
    id: "item-mob-t14-1",
    ts: notice.ts,
    role: "notice",
    text: notice.body,
    notice,
  };
}

describe("P0 Track 14 Mobile UI: Real <InlineProseNoticeView /> & <MobileInlineExtras /> Controls Bar, Detail Card & Ack Capsule Parity", () => {
  test("renders unified horizontal capsule controls bar, soft-tinted primary & quiet secondary pills with semantic icons, structured expandable detail card, and calm acked badge in BOTH Light and Dark themes", async () => {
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

      // 1) Initial unacknowledged render (also verify NoticeBubble routes to InlineProseNoticeView)
      const bubbleTree = host.render(NoticeBubble, {
        item: props.item,
        onOpenTask: props.onOpenTask,
        onPrefillReply: props.onPrefillReply,
      });
      assert.ok(
        findNodes(bubbleTree, (n) => n.props.testID === "mobile-inline-controls-bar").length === 1,
        `dark=${dark}: NoticeBubble must mount unified mobile-inline-controls-bar`,
      );

      host.reset();
      host.setDark(dark);
      const tree = host.render(InlineProseNoticeView, props);
      const initialText = collectText(tree);

      assert.equal(EMOJI_RE.test(initialText), false, `dark=${dark}: rendered notice must contain 0 emojis`);
      assert.equal(/连接器|工具箱|配置/.test(initialText), false, `dark=${dark}: zero retired client copy`);

      // Zero sticky/absolute positioning in rendered tree styles
      const stickyOrAbs = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return s.position === "sticky" || s.position === "absolute";
      });
      assert.equal(stickyOrAbs.length, 0, `dark=${dark}: rendered notice must never use sticky/absolute positioning`);

      // Unified horizontal controls bar contains BOTH fold pill and action pills
      const controlsBar = findNodes(tree, (n) => n.props.testID === "mobile-inline-controls-bar")[0];
      assert.ok(controlsBar, `dark=${dark}: missing mobile-inline-controls-bar`);
      assert.equal(flattenStyle(controlsBar.props.style).flexDirection, "row");

      const foldBtn = findNodes([controlsBar], (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      const ackBtn = findNodes([controlsBar], (n) => n.props.testID === "mobile-inline-action-ack")[0];
      const handleBtn = findNodes([controlsBar], (n) => n.props.testID === "mobile-inline-action-open_agent")[0];
      const replyBtn = findNodes([controlsBar], (n) => n.props.testID === "mobile-inline-action-reply_channel")[0];
      assert.ok(foldBtn && ackBtn && handleBtn && replyBtn, `dark=${dark}: fold toggle and all 3 action pills must share mobile-inline-controls-bar`);

      // Capsule border radii + soft-tinted primary (NOT harsh p.primary slab)
      assert.ok(Number(flattenStyle(foldBtn.props.style).borderRadius) >= 12);
      const ackStyle = flattenStyle(ackBtn.props.style);
      assert.ok(Number(ackStyle.borderRadius) >= 12);
      assert.equal(ackStyle.backgroundColor, palette.accentContainer, `dark=${dark}: primary action must use soft accentContainer`);
      assert.equal(ackStyle.borderColor, palette.accentBorder, `dark=${dark}: primary action must use soft accentBorder`);
      assert.notEqual(ackStyle.backgroundColor, palette.primary, `dark=${dark}: primary action must not use harsh solid primary slab`);

      const handleStyle = flattenStyle(handleBtn.props.style);
      assert.ok(Number(handleStyle.borderRadius) >= 12);
      assert.equal(handleStyle.backgroundColor, palette.surface2);

      // Semantic MaterialCommunityIcons inside each action pill
      assert.ok(findNodes([ackBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "check").length === 1);
      assert.ok(
        findNodes([handleBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "arrow-top-right").length === 1,
      );
      assert.ok(findNodes([replyBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "reply").length === 1);

      // Detail card starts collapsed
      assert.match(collectText([foldBtn]), /展开明细（3 项）/);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-inline-detail-list").length, 0);

      // 2) Expand structured detail card -> verify rounded border card, 3 rows, hairline dividers, and jump callbacks
      (foldBtn.props.onPress as () => void)();
      const expandedTree = host.render(InlineProseNoticeView, props);
      const expandedFold = findNodes(expandedTree, (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      assert.ok(expandedFold);
      assert.match(collectText([expandedFold]), /收起明细/);
      assert.equal(flattenStyle(expandedFold.props.style).backgroundColor, palette.accentContainer);

      const detailCard = findNodes(expandedTree, (n) => n.props.testID === "mobile-inline-detail-list")[0];
      assert.ok(detailCard, `dark=${dark}: structured detail card must render when expanded`);
      const cardStyle = flattenStyle(detailCard.props.style);
      assert.equal(cardStyle.borderRadius, 10);
      assert.ok(Number(cardStyle.borderWidth) > 0);
      assert.equal(cardStyle.backgroundColor, palette.surface2);

      const rows = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-row");
      assert.equal(rows.length, 3);
      assert.equal(Number(flattenStyle(rows[0]!.props.style).borderTopWidth), 0);
      assert.ok(Number(flattenStyle(rows[1]!.props.style).borderTopWidth) > 0, `dark=${dark}: row 2 must have hairline top separator`);
      assert.match(collectText([detailCard]), /房台码定位/);
      assert.match(collectText([detailCard]), /直达/);

      // Press both jumpable rows (agent + task)
      const jumpAgentRow = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-md-1")[0];
      const jumpTaskRow = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-md-2")[0];
      assert.ok(jumpAgentRow && jumpTaskRow);
      (jumpAgentRow.props.onPress as () => void)();
      (jumpTaskRow.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, "mac-studio/hc:monitor");
      assert.deepEqual(openedTasks, ["task-mob-node-graph"]);

      // Collapse detail card bidirectionally
      (expandedFold.props.onPress as () => void)();
      const collapsedTree = host.render(InlineProseNoticeView, props);
      assert.equal(findNodes(collapsedTree, (n) => n.props.testID === "mobile-inline-detail-list").length, 0);

      // 3) Interactive ack failure -> surfaces retry error, then retry succeeds -> acknowledged capsule pill
      const ackBtn2 = findNodes(collapsedTree, (n) => n.props.testID === "mobile-inline-action-ack")[0];
      assert.ok(ackBtn2);
      await (ackBtn2.props.onPress as () => Promise<void>)();
      const errTree = host.render(InlineProseNoticeView, props);
      const errNode = findNodes(errTree, (n) => n.props.testID === "mobile-inline-ack-error")[0];
      assert.ok(errNode, `dark=${dark}: failed ack must show retry error message`);
      assert.match(collectText([errNode]), /网络抖动/);
      assert.equal(findNodes(errTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);

      // Trigger reply_channel pill
      const replyBtn2 = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-reply_channel")[0];
      assert.ok(replyBtn2);
      (replyBtn2.props.onPress as () => void)();
      assert.ok(prefills.some((p) => p.includes("飞书")));

      // Retry ack -> succeeds and renders muted-mint ack capsule in calmer footer meta
      mockBus.nextAckResult = { ok: true };
      const ackBtnRetry = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-ack")[0];
      assert.ok(ackBtnRetry);
      await (ackBtnRetry.props.onPress as () => Promise<void>)();
      assert.equal(mockBus.ackCalls.length, 2);
      assert.equal(mockBus.ackCalls.at(-1)?.key, "incident:mob-t14-cutover");

      const ackedNotice = buildNotice(true);
      const ackedTree = host.render(InlineProseNoticeView, {
        ...props,
        item: buildItem(ackedNotice),
        notice: ackedNotice,
      });
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-open_agent").length, 1);

      const metaRow = findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-meta")[0];
      assert.ok(metaRow);
      assert.ok(Number(flattenStyle(metaRow.props.style).opacity) < 0.9, `dark=${dark}: footer meta must be de-noised`);
      const metaText = collectText([metaRow]);
      assert.match(metaText, /已同步 手机推送 · 桌面通知/);

      const ackedPill = findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-acked-tag")[0];
      assert.ok(ackedPill, `dark=${dark}: acknowledged state must render muted-mint capsule badge`);
      const pillStyle = flattenStyle(ackedPill.props.style);
      assert.ok(Number(pillStyle.borderRadius) >= 12);
      assert.equal(pillStyle.backgroundColor, palette.mintContainer);
      assert.match(collectText([ackedPill]), /已收到，后续提醒已停止/);
    }
  });

  test("renders <MobileInlineExtras /> with matching unified pill controls bar, expandable structured detail card, callbacks, and ack capsule in Light and Dark themes", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);
      const openedAgents: string[] = [];
      const openedTasks: Array<string | undefined> = [];
      const prefills: string[] = [];

      const baseProps = {
        collapsibleDetails: [
          {
            id: "ex-m1",
            label: "连接校验",
            summary: "双端心跳恢复稳定",
            status: "done" as const,
            targetKind: "agent" as const,
            targetId: "mac-studio/hc:gw",
          },
          {
            id: "ex-m2",
            label: "任务清单",
            summary: "待核对发版说明",
            status: "waiting" as const,
            targetKind: "task" as const,
            targetId: "task-rel-1",
          },
        ],
        actions: [
          {
            id: "ex-ack",
            label: "知道了",
            kind: "ack" as const,
            targetId: "incident:mob-extras-1",
            primary: true,
          },
          {
            id: "ex-open",
            label: "看任务",
            kind: "open_task" as const,
            targetId: "task-rel-1",
          },
        ],
        incidentKey: "incident:mob-extras-1",
        acknowledged: false,
        onOpenAgent: (k: string) => openedAgents.push(k),
        onOpenTask: (id?: string) => openedTasks.push(id),
        onPrefillReply: (p: string) => prefills.push(p),
      };

      const tree = host.render(MobileInlineExtras, baseProps);
      const bar = findNodes(tree, (n) => n.props.testID === "mobile-inline-controls-bar")[0];
      assert.ok(bar, `dark=${dark}: MobileInlineExtras must render unified controls bar`);
      const fold = findNodes([bar], (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      const openTaskBtn = findNodes([bar], (n) => n.props.testID === "mobile-inline-action-open_task")[0];
      assert.ok(fold && openTaskBtn);
      assert.ok(Number(flattenStyle(fold.props.style).borderRadius) >= 12);
      assert.ok(Number(flattenStyle(openTaskBtn.props.style).borderRadius) >= 12);

      // Expand & trigger `直达`
      (fold.props.onPress as () => void)();
      const expanded = host.render(MobileInlineExtras, baseProps);
      const detailCard = findNodes(expanded, (n) => n.props.testID === "mobile-inline-detail-list")[0];
      assert.ok(detailCard);
      const jumpAgent = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-ex-m1")[0];
      assert.ok(jumpAgent);
      (jumpAgent.props.onPress as () => void)();
      assert.deepEqual(openedAgents, ["mac-studio/hc:gw"]);

      // Click `看任务` action pill
      const taskAction = findNodes(expanded, (n) => n.props.testID === "mobile-inline-action-open_task")[0];
      assert.ok(taskAction);
      (taskAction.props.onPress as () => void)();
      assert.deepEqual(openedTasks, ["task-rel-1"]);

      // Render acknowledged state -> muted-mint capsule badge appears, 0 emojis
      const acked = host.render(MobileInlineExtras, { ...baseProps, acknowledged: true });
      const ackedPill = findNodes(acked, (n) => n.props.testID === "mobile-inline-acked-tag")[0];
      assert.ok(ackedPill);
      assert.equal(flattenStyle(ackedPill.props.style).backgroundColor, palette.mintContainer);
      assert.match(collectText([ackedPill]), /已收到，后续提醒已停止/);
      assert.equal(EMOJI_RE.test(collectText(acked)), false);
    }
  });
});
