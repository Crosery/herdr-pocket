/**
 * Permanent P0 Mobile Real React Render & Interaction Suite (v0.3.46-beta.2 Track 14):
 * - Compiles and genuinely renders `<InlineProseNoticeView />` (and `<NoticeBubble />`) plus
 *   `<MobileInlineExtras />` from `apps/mobile/src/components/notice.tsx` via `_tsxRenderHelper.mjs`
 *   in BOTH Light & Dark themes (pure compiled component rendering, zero source-regex inspection).
 * - Verifies:
 *   1. Unified horizontal pill strip (`mobile-inline-controls-bar`, `gap >= 8`) combining capsule
 *      `展开明细（N 项）` toggle and rounded-full `去处理` / `知道了` / `回复` action pills with
 *      semantic `MaterialCommunityIcons` (`check` / `arrow-top-right` / `reply`), soft-tinted
 *      primary capsule tokens (`p.accentContainer` + `p.accentBorder` + `p.accentText`), and
 *      accessible touch targets (`minHeight >= 32` + explicit `hitSlop`) across ALL capsules.
 *   2. Interactive expand/collapse of the structured rounded bordered detail card
 *      (`mobile-inline-detail-list`) with `alignItems === "flex-start"`, top-line aligned status
 *      dots (`marginTop === 6`), hairline dividers, vertically centered `直达` pill (`minHeight >= 32`),
 *      and working jump callbacks.
 *   3. Interactive Ack-Stop flow (failure preserves button & renders error; retry success renders
 *      muted-mint `已收到，后续提醒已停止` capsule pill with zero translucent ancestor washout,
 *      while sibling delivery telemetry stays calmed).
 *   4. Zero raw internal ID leakage (`feishu-group:oc_deadbeef1234`, `32bfdcc1f909/hc:t5bt`) in
 *      rendered UI text, zero emojis, zero `sticky`/`absolute` positioning, zero retired copy.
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
const RAW_FEISHU_GROUP_ID = "feishu-group:oc_deadbeef1234";
const RAW_AGENT_KEY = "32bfdcc1f909/hc:t5bt";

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

function assertCapsuleHitSlop(node: RenderedNode, label: string): void {
  const hs = node.props.hitSlop as { top?: number; bottom?: number; left?: number; right?: number } | undefined;
  assert.ok(
    hs && typeof hs === "object" && (hs.top ?? 0) >= 6 && (hs.bottom ?? 0) >= 6 && (hs.left ?? 0) >= 4 && (hs.right ?? 0) >= 4,
    `${label}: must define touch-friendly hitSlop >= {top:6,bottom:6,left:4,right:4} (got ${JSON.stringify(hs)})`,
  );
}

function buildNotice(acknowledged = false): Notice {
  return {
    id: "mob-t14-1",
    ts: FIXED_TS,
    kind: "blocked",
    title: "终端 Monitor · 节点图更新",
    body: "[[anchor:a-mon]] 讲清房台码用处了，也更新了给同事看的节点图。",
    verdict: "decide",
    agent: RAW_AGENT_KEY,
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
        targetId: RAW_AGENT_KEY,
        status: "urgent",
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
        targetId: "incident:mob-t14-cutover",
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
    id: "item-mob-t14-1",
    ts: notice.ts,
    role: "notice",
    text: notice.body,
    notice,
  };
}

describe("P0 Track 14 Mobile UI: Real <InlineProseNoticeView /> & <MobileInlineExtras /> Controls Bar, Top-Aligned Detail Card, Touch Targets, Full-Opacity Ack Pill & Zero Raw IDs", () => {
  test("renders unified capsule controls bar (minHeight>=32 + hitSlop + gap>=8), flex-start detail card, 100% opaque acked badge ancestor path, and calm telemetry in BOTH Light and Dark themes", async () => {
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

      // Verify NoticeBubble routes to InlineProseNoticeView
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

      const stickyOrAbs = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return s.position === "sticky" || s.position === "absolute";
      });
      assert.equal(stickyOrAbs.length, 0, `dark=${dark}: rendered notice must never use sticky/absolute positioning`);

      // Unified horizontal controls bar with gap >= 8, stretch width, and DIRECT action children (P1-5: no indivisible action wrapper kicking whole group to line 2)
      const controlsBar = findNodes(tree, (n) => n.props.testID === "mobile-inline-controls-bar")[0];
      assert.ok(controlsBar, `dark=${dark}: missing mobile-inline-controls-bar`);
      const barStyle = flattenStyle(controlsBar.props.style);
      assert.equal(barStyle.flexDirection, "row");
      assert.equal(barStyle.alignSelf, "stretch");
      assert.equal(barStyle.maxWidth, "100%");
      assert.ok(Number(barStyle.gap) >= 8, `dark=${dark}: controls bar gap must be >= 8 (got ${barStyle.gap})`);

      const directChildren = controlsBar.children.filter(
        (c): c is RenderedNode => typeof c === "object" && c !== null,
      );
      const foldBtn = directChildren.find((n) => n.props.testID === "mobile-inline-fold-toggle");
      const ackBtn = directChildren.find((n) => n.props.testID === "mobile-inline-action-ack");
      const handleBtn = directChildren.find((n) => n.props.testID === "mobile-inline-action-open_agent");
      const replyBtn = directChildren.find((n) => n.props.testID === "mobile-inline-action-reply_channel");
      const anchorChip = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-a-mon")[0];
      assert.ok(
        foldBtn && ackBtn && handleBtn && replyBtn && anchorChip,
        `dark=${dark}: P1-5 fold toggle and every action Pressable must be direct children of mobile-inline-controls-bar`,
      );

      // Touch targets >= 32 + hitSlop + capsule borderRadius >= 12 on EVERY capsule button
      for (const [label, btn] of [
        ["fold", foldBtn],
        ["ack", ackBtn],
        ["open_agent", handleBtn],
        ["reply_channel", replyBtn],
        ["anchor", anchorChip],
      ] as const) {
        const st = flattenStyle(btn.props.style);
        assert.ok(Number(st.borderRadius) >= 12, `dark=${dark}: ${label} must be capsule pill`);
        assert.ok(Number(st.minHeight) >= 32, `dark=${dark}: ${label} must have minHeight >= 32 (got ${st.minHeight})`);
        assertCapsuleHitSlop(btn, `dark=${dark} ${label}`);
      }

      // Soft-tinted primary capsule (never harsh p.primary slab)
      const ackStyle = flattenStyle(ackBtn.props.style);
      assert.equal(ackStyle.backgroundColor, palette.accentContainer);
      assert.equal(ackStyle.borderColor, palette.accentBorder);
      assert.notEqual(ackStyle.backgroundColor, palette.primary);
      assert.equal(flattenStyle(handleBtn.props.style).backgroundColor, palette.surface2);

      // Semantic icons inside action pills
      assert.equal(findNodes([ackBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "check").length, 1);
      assert.equal(findNodes([handleBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "arrow-top-right").length, 1);
      assert.equal(findNodes([replyBtn], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "reply").length, 1);

      // 2) Expand structured detail card -> flex-start alignment, top-line dot marginTop: 6, centered 直达 pill minHeight >= 32 + hitSlop
      (foldBtn.props.onPress as () => void)();
      const expandedTree = host.render(InlineProseNoticeView, props);
      const expandedFold = findNodes(expandedTree, (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      assert.ok(expandedFold);
      assert.match(collectText([expandedFold]), /收起明细/);

      const detailCard = findNodes(expandedTree, (n) => n.props.testID === "mobile-inline-detail-list")[0];
      assert.ok(detailCard);
      const cardStyle = flattenStyle(detailCard.props.style);
      assert.equal(cardStyle.borderRadius, 10);
      assert.ok(Number(cardStyle.borderWidth) > 0);
      assert.equal(cardStyle.backgroundColor, palette.surface2);

      const rows = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-row");
      assert.equal(rows.length, 3);
      assert.equal(flattenStyle(rows[0]!.props.style).alignItems, "flex-start", `dark=${dark}: detail row must alignItems: flex-start`);
      assert.equal(Number(flattenStyle(rows[0]!.props.style).borderTopWidth), 0);
      assert.ok(Number(flattenStyle(rows[1]!.props.style).borderTopWidth) > 0);

      const dots = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-dot");
      assert.equal(dots.length, 3);
      assert.equal(flattenStyle(dots[0]!.props.style).marginTop, 6, `dark=${dark}: status dot must anchor to line 1 (marginTop: 6)`);

      const jumpAgentRow = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-md-1")[0];
      const jumpAgentPill = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-pill-md-1")[0];
      const jumpTaskRow = findNodes([detailCard], (n) => n.props.testID === "mobile-inline-detail-jump-md-2")[0];
      assert.ok(jumpAgentRow && jumpAgentPill && jumpTaskRow);
      assert.ok(Number(flattenStyle(jumpAgentRow.props.style).minHeight) >= 32);
      assertCapsuleHitSlop(jumpAgentRow, `dark=${dark} jumpAgentRow`);
      assert.equal(flattenStyle(jumpAgentPill.props.style).alignSelf, "center");
      assert.ok(Number(flattenStyle(jumpAgentPill.props.style).minHeight) >= 32);

      (jumpAgentRow.props.onPress as () => void)();
      (jumpTaskRow.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, RAW_AGENT_KEY);
      assert.deepEqual(openedTasks, ["task-mob-node-graph"]);

      // Collapse detail card bidirectionally
      (expandedFold.props.onPress as () => void)();
      const collapsedTree = host.render(InlineProseNoticeView, props);
      assert.equal(findNodes(collapsedTree, (n) => n.props.testID === "mobile-inline-detail-list").length, 0);

      // 3) Interactive ack failure -> retry -> acknowledged capsule pill with 100% opaque ancestor path!
      const ackBtn2 = findNodes(collapsedTree, (n) => n.props.testID === "mobile-inline-action-ack")[0];
      assert.ok(ackBtn2);
      await (ackBtn2.props.onPress as () => Promise<void>)();
      const errTree = host.render(InlineProseNoticeView, props);
      assert.match(collectText(findNodes(errTree, (n) => n.props.testID === "mobile-inline-ack-error")), /网络抖动/);
      assert.equal(findNodes(errTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);

      const replyBtn2 = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-reply_channel")[0];
      assert.ok(replyBtn2);
      (replyBtn2.props.onPress as () => void)();
      assert.ok(prefills.some((p) => p.includes("飞书")));

      mockBus.nextAckResult = { ok: true };
      const ackBtnRetry = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-ack")[0];
      assert.ok(ackBtnRetry);
      await (ackBtnRetry.props.onPress as () => Promise<void>)();
      assert.equal(mockBus.ackCalls.length, 2);

      const ackedNotice = buildNotice(true);
      const ackedTree = host.render(InlineProseNoticeView, {
        ...props,
        item: buildItem(ackedNotice),
        notice: ackedNotice,
      });
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-open_agent").length, 1);

      // Verify telemetry wrapper is calmed, while acked pill and EVERY ancestor has NO opacity < 1!
      const telemetryNode = findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-meta-telemetry")[0];
      assert.ok(telemetryNode);
      assert.ok(Number(flattenStyle(telemetryNode.props.style).opacity) < 0.9);
      assert.match(collectText([telemetryNode]), /已同步 手机推送 · 桌面通知/);

      const ackedPath = findPathToNode(ackedTree, (n) => n.props.testID === "mobile-inline-acked-tag");
      assert.ok(ackedPath && ackedPath.length > 0, `dark=${dark}: missing mobile-inline-acked-tag`);
      for (const ancestor of ackedPath) {
        const op = flattenStyle(ancestor.props.style).opacity;
        assert.ok(
          op === undefined || Number(op) === 1,
          `dark=${dark}: acked pill and every ancestor must have full opacity (found ${String(op)} on ${ancestor.tag} testID=${String(ancestor.props.testID ?? "")})`,
        );
      }
      const ackedPill = ackedPath[ackedPath.length - 1]!;
      assert.equal(flattenStyle(ackedPill.props.style).backgroundColor, palette.mintContainer);
      assert.match(collectText([ackedPill]), /已收到，后续提醒已停止/);
    }
  });

  test("sanitizes raw internal IDs (feishu-group:oc_*, <host>/hc:*) across InlineProseNoticeView, MobileInlineExtras, and anchor peeks while preserving raw routing callbacks", () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      mockBus.pushedRoutes = [];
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

      // Expand details AND tap origin anchor to open anchor peek
      const fold = findNodes(tree, (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      const originAnchor = findNodes(tree, (n) => n.props.testID === "mobile-inline-anchor-origin")[0];
      assert.ok(fold && originAnchor);
      (fold.props.onPress as () => void)();
      (originAnchor.props.onPress as () => void)();

      const openTree = host.render(InlineProseNoticeView, nProps);
      assert.equal(findNodes(openTree, (n) => n.props.testID === "mobile-inline-anchor-peek").length, 1);
      const rendered = collectText(openTree);
      assert.equal(rendered.includes("oc_deadbeef1234"), false, `dark=${dark}: raw oc_deadbeef1234 must never leak`);
      assert.equal(rendered.includes("feishu-group:"), false, `dark=${dark}: raw feishu-group: must never leak`);
      assert.equal(rendered.includes("32bfdcc1f909/hc:"), false, `dark=${dark}: raw 32bfdcc1f909/hc: must never leak`);
      assert.equal(rendered.includes("hc:t5bt"), false, `dark=${dark}: raw hc:t5bt must never leak`);
      assert.match(rendered, /飞书群聊/);
      assert.match(rendered, /Agent 会话/);

      // Routing callback still receives raw agent key
      const handleBtn = findNodes(openTree, (n) => n.props.testID === "mobile-inline-action-open_agent")[0];
      assert.ok(handleBtn);
      (handleBtn.props.onPress as () => void)();
      assert.equal(mockBus.pushedRoutes.at(-1)?.params?.key, RAW_AGENT_KEY);

      // MobileInlineExtras parity check (touch targets + raw ID sanitization + ack capsule full opacity)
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
          { id: "ex-open", label: "看任务", kind: "open_task" as const, targetId: "task-rel-1" },
        ],
        acknowledged: true,
        onOpenAgent: (k: string) => openedAgents.push(k),
        onOpenTask: (id?: string) => openedTasks.push(id),
      };

      const exTree = host.render(MobileInlineExtras, exProps);
      const exFold = findNodes(exTree, (n) => n.props.testID === "mobile-inline-fold-toggle")[0];
      const exAnchor = findNodes(exTree, (n) => n.props.testID === "mobile-inline-anchor-ex-raw")[0];
      const exTask = findNodes(exTree, (n) => n.props.testID === "mobile-inline-action-open_task")[0];
      assert.ok(exFold && exAnchor && exTask);
      assert.ok(Number(flattenStyle(exFold.props.style).minHeight) >= 32);
      assert.ok(Number(flattenStyle(exTask.props.style).minHeight) >= 32);
      assertCapsuleHitSlop(exFold, `dark=${dark} exFold`);
      assertCapsuleHitSlop(exTask, `dark=${dark} exTask`);

      (exFold.props.onPress as () => void)();
      (exAnchor.props.onPress as () => void)();
      const exOpen = host.render(MobileInlineExtras, exProps);
      const exText = collectText(exOpen);
      assert.equal(exText.includes("oc_deadbeef1234"), false);
      assert.equal(exText.includes("feishu-group:"), false);
      assert.equal(exText.includes("32bfdcc1f909/hc:"), false);
      assert.match(exText, /飞书群聊/);
      assert.match(exText, /Agent 会话/);
      assert.match(exText, /已收到，后续提醒已停止/);
      assert.equal(EMOJI_RE.test(exText), false);

      const exJump = findNodes(exOpen, (n) => n.props.testID === "mobile-inline-detail-jump-ex-m1")[0];
      assert.ok(exJump);
      (exJump.props.onPress as () => void)();
      assert.deepEqual(openedAgents, [RAW_AGENT_KEY]);

      (exTask.props.onPress as () => void)();
      assert.deepEqual(openedTasks, ["task-rel-1"]);
    }
  });
});
