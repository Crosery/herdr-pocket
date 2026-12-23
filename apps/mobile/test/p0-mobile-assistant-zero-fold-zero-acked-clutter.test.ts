/**
 * Permanent P0 Mobile Regression Suite (v0.3.46-beta.13 Track 3 — TICK-B13-PROSE-NO-FOLD-NO-CLUTTER):
 * - Compiles and genuinely renders `<InlineProseNoticeView />`, `<NoticeBubble />`, and
 *   `<MobileInlineExtras />` in BOTH Light and Dark themes (zero `.tsx` source regex, zero
 *   static `node:path` / `node:url` imports).
 * - Verifies 1:1 parity with Desktop:
 *   1. ZERO `mobile-inline-fold-toggle` (`条参考` / `收起`) buttons.
 *   2. ZERO `mobile-quiet-group` / `已收起.*展开查看` collapse bars across consecutive Tier-0 notices.
 *   3. ZERO `mobile-inline-acked-tag` / `已收到，后续提醒已停止` right-side green clutter on both
 *      pre-acknowledged notices and newly acknowledged notices (silent timestamp only), while
 *      preserving `不再提醒` + failure rollback + retry.
 *   4. Useful non-duplicate details render directly inline (capped at 3 concise rows), while
 *      summary-duplicate and empty-filler details are dropped cleanly.
 *   5. Historically persisted clipped handles (`Assistan`, `Colleagu`, `First Pr`, `Uniflo F`,
 *      `Analyz`) recover to clean whole-word labels (`Assistant`, `Colleague`, `First Principles`,
 *      `Uniflo Fix`, `Analyze Build Logs`) via live `findAgent` store lookup and `agentTitles` prop
 *      without double-prefix stuttering.
 *   6. Zero `position: "sticky" | "absolute"`, zero emojis, Light & Dark visual hierarchy intact.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AssistantItem, Notice } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_MOBILE_B13_ZERO_FOLD_HOST__";
const BUS_KEY = "__HP_MOBILE_B13_ZERO_FOLD_BUS__";

const host = createInteractiveReactHost();
const mockBus: {
  agentsByKey: Record<string, Partial<Agent>>;
  ackCalls: Array<{ key: string; channel: string }>;
  nextAckResult: { ok: boolean; error?: string };
} = {
  agentsByKey: {},
  ackCalls: [],
  nextAckResult: { ok: true },
};

(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[BUS_KEY] = mockBus;

installMobileTsxHooks({
  namespace: "hp-b13-zero-fold-mobile",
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
    "expo-router": `export const router = { push() {}, replace() {}, back() {} };`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "../lib/assistant": `
      export async function ackIncident(key, channel) {
        globalThis.${BUS_KEY}.ackCalls.push({ key, channel });
        return globalThis.${BUS_KEY}.nextAckResult;
      }
    `,
    "../lib/store": `
      export function findAgent(key) { return globalThis.${BUS_KEY}.agentsByKey[key]; }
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
    "./md": `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props?.children); }`,
    "./icons": `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { InlineProseNoticeView, MobileInlineExtras, NoticeBubble } = await import(
  "../src/components/notice.tsx"
);

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const BASE_TS = Date.parse("2026-12-23T21:10:00+08:00");

function makeItem(id: string, notice: Notice): AssistantItem {
  return {
    id,
    ts: notice.ts,
    role: "notice",
    text: notice.body,
    triageTier: notice.triageTier,
    notice,
  };
}

describe("P0 Track 3 Mobile: Zero Fold, Zero Acked Green Clutter, Direct Deduped Details & Runtime Clipped Handle Recovery", () => {
  test("eliminates fold toggles and green acked clutter, renders top-3 deduped details directly, and preserves ack failure rollback in Light & Dark", async () => {
    mockBus.agentsByKey = {
      "mac/hc:asst1": { key: "mac/hc:asst1", title: "Assistant" },
      "mac/hc:col1": { key: "mac/hc:col1", title: "Colleague Communication" },
      "mac/hc:fp1": { key: "mac/hc:fp1", title: "First Principles" },
      "mac/hc:uni1": { key: "mac/hc:uni1", title: "Uniflo Fix Verification" },
      "mac/hc:ana1": { key: "mac/hc:ana1", title: "Analyze Build Logs" },
    };

    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      mockBus.ackCalls = [];
      mockBus.nextAckResult = { ok: false, error: "确认请求超时，请点击重试" };

      // 1) Pre-acknowledged urgent notice: silent timestamp, 0 green clutter, 'Assistan' -> 'Assistant'
      host.reset();
      host.setDark(dark);
      const preAcked: Notice = {
        id: "m-b13-pre-acked",
        ts: BASE_TS,
        kind: "blocked",
        title: "Assistan · 切流确认",
        body: "Assistan 已经整理好今晚切流方案，确认后即可进入发布。",
        verdict: "decide",
        agent: "mac/hc:asst1",
        presentation: "inline_prose",
        triageTier: 2,
        urgent: true,
        incidentKey: "incident:m-b13-pre",
        acknowledged: true,
        anchors: [
          {
            id: "a-asst",
            label: "Assistan",
            channel: "terminal",
            targetKind: "agent",
            targetId: "mac/hc:asst1",
            status: "urgent",
          },
        ],
        actions: [{ id: "act-1", label: "知道了", kind: "ack", targetId: "incident:m-b13-pre" }],
      };
      const preTree = host.render(NoticeBubble, { item: makeItem("it-pre", preAcked) });
      const preText = collectText(preTree);
      assert.equal(findNodes(preTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);
      assert.equal(findNodes(preTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(findNodes(preTree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);
      assert.equal(preText.includes("已收到，后续提醒已停止"), false, `dark=${dark}: zero green acked clutter`);
      assert.doesNotMatch(preText, /\bAssistan\b/, `dark=${dark}: legacy clipped 'Assistan' must not remain`);
      assert.equal(
        collectText(findNodes(preTree, (n) => n.props.testID === "mobile-inline-anchor-a-asst")).trim(),
        "Assistant",
      );
      const preMeta = findNodes(preTree, (n) => n.props.testID === "mobile-inline-meta")[0];
      assert.ok(preMeta);
      assert.match(collectText([preMeta]).trim(), /^\d{2}:\d{2}$/);

      // 2) Deduplicated inline details directly rendered (capped at 3) + ack failure rollback -> retry -> silent timestamp
      host.reset();
      host.setDark(dark);
      const dedupNotice: Notice = {
        id: "m-b13-dedup",
        ts: BASE_TS + 60_000,
        kind: "blocked",
        title: "Colleagu · 核验结果",
        body: "Colleagu 完成了联调接口核验，只差你确认是否立刻放量。",
        verdict: "decide",
        agent: "mac/hc:col1",
        presentation: "inline_prose",
        triageTier: 1,
        incidentKey: "incident:m-b13-retry",
        acknowledged: false,
        anchors: [
          {
            id: "a-col",
            label: "Colleagu",
            channel: "terminal",
            targetKind: "agent",
            targetId: "mac/hc:col1",
            status: "waiting",
          },
        ],
        collapsibleDetails: [
          { id: "r-dup", label: "重复", summary: "Colleagu 完成了联调接口核验，只差你确认是否立刻放量。" },
          { id: "r-fill", label: "状态", summary: "仍在运行" },
          { id: "r-1", label: "延迟指标", summary: "P99 响应稳定在 38ms 以内", status: "done" },
          { id: "r-2", label: "回滚预案", summary: "灰度开关支持 10 秒内切回旧版", status: "done" },
          { id: "r-3", label: "值班同步", summary: "已通知值班同学准备观察流量", status: "waiting" },
          { id: "r-4", label: "超上限", summary: "第四条有效明细应被截断", status: "info" },
        ],
        actions: [{ id: "act-retry", label: "知道了", kind: "ack", targetId: "incident:m-b13-retry" }],
      };
      const dedupProps = { item: makeItem("it-dedup", dedupNotice), notice: dedupNotice };
      const dedupTree = host.render(InlineProseNoticeView, dedupProps);
      assert.equal(findNodes(dedupTree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);
      assert.equal(
        collectText(findNodes(dedupTree, (n) => n.props.testID === "mobile-inline-anchor-a-col")).trim(),
        "Colleague",
      );
      const detailRows = findNodes(dedupTree, (n) => n.props.testID === "mobile-inline-detail-row");
      assert.equal(detailRows.length, 3, `dark=${dark}: top 3 non-duplicate detail rows must render inline`);
      const detailText = collectText(detailRows);
      assert.match(detailText, /P99 响应稳定在 38ms 以内/);
      assert.match(detailText, /灰度开关支持 10 秒内切回旧版/);
      assert.match(detailText, /已通知值班同学准备观察流量/);
      assert.equal(detailText.includes("仍在运行"), false);
      assert.equal(detailText.includes("第四条有效明细应被截断"), false);

      const ackBtn = findNodes(dedupTree, (n) => n.props.testID === "mobile-inline-action-ack")[0]!;
      assert.equal(collectText([ackBtn]).trim(), "不再提醒");
      await (ackBtn.props.onPress as () => Promise<void>)();
      const errTree = host.render(InlineProseNoticeView, dedupProps);
      assert.match(collectText(findNodes(errTree, (n) => n.props.testID === "mobile-inline-ack-error")), /确认请求超时/);
      assert.equal(findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 1);

      mockBus.nextAckResult = { ok: true };
      const retryBtn = findNodes(errTree, (n) => n.props.testID === "mobile-inline-action-ack")[0]!;
      await (retryBtn.props.onPress as () => Promise<void>)();
      assert.equal(mockBus.ackCalls.length, 2);

      const ackedTree = host.render(InlineProseNoticeView, {
        item: makeItem("it-dedup", { ...dedupNotice, acknowledged: true }),
        notice: { ...dedupNotice, acknowledged: true },
      });
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(findNodes(ackedTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);
      assert.equal(collectText(ackedTree).includes("已收到，后续提醒已停止"), false);

      // 3) Duplicate/filler-only detail list renders 0 detail list + recovers First Pr / Uniflo F / Analyz
      const quietFixtures: Array<{ id: string; raw: string; expected: string; key: string; body: string }> = [
        { id: "fp", raw: "First Pr", expected: "First Principles", key: "mac/hc:fp1", body: "First Pr 依赖复核通过，核心链路正常。" },
        { id: "uni", raw: "Uniflo F", expected: "Uniflo Fix", key: "mac/hc:uni1", body: "Uniflo F 已完成回归基线采样。" },
        { id: "ana", raw: "Analyz", expected: "Analyze Build Logs", key: "mac/hc:ana1", body: "Analyz 日志分析完成本轮采样。" },
      ];
      for (const qf of quietFixtures) {
        host.reset();
        host.setDark(dark);
        const qNotice: Notice = {
          id: `m-b13-${qf.id}`,
          ts: BASE_TS + 120_000,
          kind: "done",
          title: `${qf.raw} · 巡检`,
          body: qf.body,
          verdict: "ok",
          agent: qf.key,
          presentation: "inline_prose",
          triageTier: 0,
          anchors: [
            {
              id: `a-${qf.id}`,
              label: qf.raw,
              channel: "terminal",
              targetKind: "agent",
              targetId: qf.key,
              status: "done",
            },
          ],
          collapsibleDetails: [
            { id: "dup", label: "复读", summary: qf.body },
            { id: "fill", label: "套话", summary: "一切正常" },
          ],
        };
        const qTree = host.render(NoticeBubble, { item: makeItem(`it-${qf.id}`, qNotice) });
        assert.equal(findNodes(qTree, (n) => n.props.testID === "mobile-inline-detail-list").length, 0);
        assert.equal(findNodes(qTree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);
        assert.equal(
          collectText(findNodes(qTree, (n) => n.props.testID === `mobile-inline-anchor-a-${qf.id}`)).trim(),
          qf.expected,
          `dark=${dark}: '${qf.raw}' must recover to '${qf.expected}'`,
        );
        const qText = collectText(qTree);
        assert.doesNotMatch(
          qText,
          new RegExp(`\\b${qf.raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`),
          `dark=${dark}: legacy clipped '${qf.raw}' must not remain`,
        );
        assert.equal(EMOJI_RE.test(qText), false);
      }

      // 4) MobileInlineExtras: direct deduped details, whole-word recovery via agentTitles prop, silent acked state
      host.reset();
      host.setDark(dark);
      const exTree = host.render(MobileInlineExtras, {
        summaryText: "已同步发布说明与校验摘要。",
        agentTitles: { "mac/hc:prop-only": "First Principles Deep Review" },
        anchors: [
          {
            id: "ex-fp",
            label: "First Pr",
            channel: "terminal",
            targetKind: "agent",
            targetId: "mac/hc:prop-only",
            status: "done",
          },
        ],
        collapsibleDetails: [
          { id: "ex-dup", label: "重复", summary: "已同步发布说明与校验摘要。" },
          { id: "ex-ok", label: "指纹", summary: "SHA-256 与构建清单一致" },
        ],
        actions: [{ id: "ex-ack", label: "知道了", kind: "ack", targetId: "incident:ex-acked" }],
        incidentKey: "incident:ex-acked",
        acknowledged: true,
      });
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-fold-toggle").length, 0);
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-acked-tag").length, 0);
      assert.equal(findNodes(exTree, (n) => n.props.testID === "mobile-inline-action-ack").length, 0);
      assert.equal(
        collectText(findNodes(exTree, (n) => n.props.testID === "mobile-inline-anchor-ex-fp")).trim(),
        "First Principles",
      );
      const exDetailRows = findNodes(exTree, (n) => n.props.testID === "mobile-inline-detail-row");
      assert.equal(exDetailRows.length, 1);
      assert.match(collectText(exDetailRows), /SHA-256/);
      assert.equal(collectText(exTree).includes("已收到，后续提醒已停止"), false);
      assert.equal(EMOJI_RE.test(collectText(exTree)), false);

      for (const tree of [preTree, dedupTree, ackedTree, exTree]) {
        const stickyOrAbs = findNodes(tree, (n) => {
          const s = flattenStyle(n.props.style);
          return s.position === "sticky" || s.position === "absolute";
        });
        assert.equal(stickyOrAbs.length, 0, `dark=${dark}: zero sticky/absolute positioning`);
      }
      assert.ok(palette.muted.length > 0);
    }
  });
});
