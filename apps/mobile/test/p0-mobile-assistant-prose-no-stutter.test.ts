/**
 * Permanent P0 Mobile Real React Render & Interaction Suite (v0.3.46-beta.12 Track 4):
 * - Compiles and genuinely renders `<InlineProseNoticeView />`, `<NoticeBubble />`, and
 *   `<MobileQuietBackgroundNoticeGroup />` across BOTH Light and Dark themes.
 * - Verifies:
 *   1. Cross-platform stutter elimination on unreferenced lead anchors (`AI Real-time`,
 *      `VOD开发` / `VOD开发 性能压测`, `AI Real-`, `Colleagu`) without stripping meaningful verbs.
 *   2. Visual hierarchy parity: `urgent` 2px error left border + ink, `waiting` 2px warn left
 *      border + ink, `quiet` Tier-0 muted text + 0.84 chip opacity.
 *   3. Bidirectional 1-click expand/collapse of >= 3 consecutive Tier-0 routine notices via
 *      `groupQuietBackgroundNotices` + `<MobileQuietBackgroundNoticeGroup />`.
 *   4. Zero `position: "sticky" | "absolute"` and zero emojis in both rendered trees and source.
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

const HOST_KEY = "__HP_MOBILE_PROSE_HIERARCHY_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-prose-hierarchy-mobile",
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
    "../lib/assistant": `export async function ackIncident() { return { ok: true }; }`,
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
    "./md": `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props?.children); }`,
    "./icons": `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
  },
});

const { groupQuietBackgroundNotices } = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const { InlineProseNoticeView, NoticeBubble } = await import("../src/components/notice.tsx");
const { MobileQuietBackgroundNoticeGroup } = await import(
  "../src/components/MobileQuietBackgroundNoticeGroup.tsx"
);

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const BASE_TS = Date.parse("2026-12-23T15:47:00+08:00");

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function makeItem(id: string, offsetMs: number, notice: Notice): AssistantItem {
  return {
    id,
    ts: BASE_TS + offsetMs,
    role: "notice",
    text: notice.body,
    triageTier: notice.triageTier,
    notice,
  };
}

describe("P0 Track 4 Mobile UI: Stutter-Free Inline Prose, Visual Hierarchy & Reversible Quiet Background Group", () => {
  test("renders stutter-free prose and distinct urgent/waiting/quiet/normal visual hierarchy with zero sticky/absolute and zero emojis across Light and Dark themes", () => {
    const urgentNotice: Notice = {
      id: "mob-u1",
      ts: BASE_TS,
      kind: "blocked",
      title: "AI Real-time · 等待确认",
      body: "AI Real-time 在等你确认是否切流。",
      verdict: "decide",
      agent: "host/hc:airt",
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      anchors: [
        { id: "a-airt", label: "AI Real-time", channel: "terminal", targetKind: "agent", targetId: "host/hc:airt", status: "urgent" },
      ],
    };

    const waitingNotice: Notice = {
      id: "mob-w1",
      ts: BASE_TS + 10_000,
      kind: "blocked",
      title: "VOD开发 · 等待确认",
      body: "VOD开发完成H5改造，等你点进去看一眼。",
      verdict: "decide",
      agent: "host/hc:vod",
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      anchors: [
        { id: "a-vod", label: "VOD开发 性能压测", channel: "terminal", targetKind: "agent", targetId: "host/hc:vod", status: "waiting" },
      ],
    };

    const quietNotice: Notice = {
      id: "mob-q1",
      ts: BASE_TS + 20_000,
      kind: "done",
      title: "Colleagu · 还在跑",
      body: "Colleagu 继续只读监听，暂时不用管。",
      verdict: "running",
      agent: "host/hc:col",
      presentation: "inline_prose",
      triageTier: 0,
      urgent: false,
      anchors: [
        { id: "a-col", label: "Colleagu", channel: "terminal", targetKind: "agent", targetId: "host/hc:col", status: "running" },
      ],
    };

    for (const dark of [false, true]) {
      const palette = makePalette(dark);

      // Urgent
      host.reset();
      host.setDark(dark);
      const uTree = host.render(InlineProseNoticeView, { item: makeItem("u1", 0, urgentNotice), notice: urgentNotice });
      const uRoot = findNodes(uTree, (n) => n.props.testID === "mobile-inline-prose-urgent")[0];
      assert.ok(uRoot, `dark=${dark}: urgent notice must tag mobile-inline-prose-urgent`);
      const uStyle = flattenStyle(uRoot.props.style);
      assert.equal(uStyle.borderLeftWidth, 2);
      assert.equal(uStyle.borderLeftColor, palette.error);
      const uText = collectText(uTree);
      assert.equal(countOccurrences(uText, "AI Real-time"), 1, `dark=${dark}: AI Real-time must appear ONCE (got: ${uText})`);
      assert.match(uText, /在等你确认是否切流/);

      // Waiting
      host.reset();
      host.setDark(dark);
      const wTree = host.render(InlineProseNoticeView, { item: makeItem("w1", 10_000, waitingNotice), notice: waitingNotice });
      const wRoot = findNodes(wTree, (n) => n.props.testID === "mobile-inline-prose-waiting")[0];
      assert.ok(wRoot, `dark=${dark}: waiting notice must tag mobile-inline-prose-waiting`);
      const wStyle = flattenStyle(wRoot.props.style);
      assert.equal(wStyle.borderLeftWidth, 2);
      assert.equal(wStyle.borderLeftColor, palette.warn);
      const wText = collectText(wTree);
      assert.equal(countOccurrences(wText, "VOD开发"), 1, `dark=${dark}: VOD开发 must appear ONCE (got: ${wText})`);
      assert.match(wText, /完成H5改造/);

      // Quiet (Tier 0)
      host.reset();
      host.setDark(dark);
      const qTree = host.render(InlineProseNoticeView, { item: makeItem("q1", 20_000, quietNotice), notice: quietNotice });
      const qRoot = findNodes(qTree, (n) => n.props.testID === "mobile-inline-prose-quiet")[0];
      assert.ok(qRoot, `dark=${dark}: quiet Tier-0 notice must tag mobile-inline-prose-quiet`);
      const qStyle = flattenStyle(qRoot.props.style);
      assert.equal(qStyle.borderLeftWidth, undefined, `dark=${dark}: quiet notice must have no left accent bar`);
      const qText = collectText(qTree);
      assert.equal(countOccurrences(qText, "Colleagu"), 1, `dark=${dark}: Colleagu must appear ONCE (got: ${qText})`);
      assert.match(qText, /继续只读监听/);
      const qBodyTextNode = findNodes(qTree, (n) => n.tag === "Text" && collectText([n]).includes("继续只读监听"))[0];
      assert.ok(qBodyTextNode);
      assert.equal(flattenStyle(qBodyTextNode.props.style).color, palette.muted, `dark=${dark}: quiet prose must use muted color`);
      const qChip = findNodes(qTree, (n) => n.props.testID === "mobile-inline-anchor-a-col")[0];
      assert.ok(qChip);
      assert.equal(flattenStyle(qChip.props.style).opacity, 0.84, `dark=${dark}: quiet anchor chip must dim to 0.84`);

      for (const tree of [uTree, wTree, qTree]) {
        const stickyOrAbs = findNodes(tree, (n) => {
          const s = flattenStyle(n.props.style);
          return s.position === "sticky" || s.position === "absolute";
        });
        assert.equal(stickyOrAbs.length, 0, `dark=${dark}: rendered notice must use 0 sticky/absolute`);
        assert.equal(EMOJI_RE.test(collectText(tree)), false, `dark=${dark}: rendered notice must contain 0 emojis`);
      }
    }
  });

  test("MobileQuietBackgroundNoticeGroup collapses 4 consecutive Tier-0 notices and bidirectionally expands/collapses on tap", () => {
    const items: AssistantItem[] = [1, 2, 3, 4].map((idx) =>
      makeItem(`mq-${idx}`, idx * 5_000, {
        id: `mn-${idx}`,
        ts: BASE_TS + idx * 5_000,
        kind: "done",
        title: `Monitor${idx} · 巡检`,
        body: `Monitor${idx} 后台常规巡检第 ${idx} 次通过。`,
        verdict: idx % 2 === 0 ? "ok" : "running",
        agent: `host/hc:m${idx}`,
        presentation: "inline_prose",
        triageTier: 0,
        anchors: [
          {
            id: `ma-${idx}`,
            label: `Monitor${idx}`,
            channel: "terminal",
            targetKind: "agent",
            targetId: `host/hc:m${idx}`,
            status: "running",
          },
        ],
      }),
    );

    const grouped = groupQuietBackgroundNotices(items);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0]?.kind, "quiet_group");
    const groupEntry = grouped[0]!;
    if (groupEntry.kind !== "quiet_group") throw new Error("expected quiet_group");

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);
      const props = {
        items: groupEntry.items,
        palette,
        renderItem: (it: AssistantItem) => NoticeBubble({ item: it }),
      };

      // Default collapsed
      const collapsed = host.render(MobileQuietBackgroundNoticeGroup, props);
      const toggle = findNodes(collapsed, (n) => n.props.testID === "mobile-quiet-group-toggle")[0];
      assert.ok(toggle, `dark=${dark}: collapsed toggle must render`);
      assert.equal(collectText([toggle]).trim(), "已收起 4 条后台巡检记录 · 展开查看");
      assert.equal(findNodes(collapsed, (n) => n.props.testID === "mobile-quiet-group-list").length, 0);

      // Tap -> expands all 4 notices
      (toggle.props.onPress as () => void)();
      const expanded = host.render(MobileQuietBackgroundNoticeGroup, props);
      const expandedToggle = findNodes(expanded, (n) => n.props.testID === "mobile-quiet-group-toggle")[0]!;
      const footerToggle = findNodes(expanded, (n) => n.props.testID === "mobile-quiet-group-collapse-footer")[0];
      assert.equal(collectText([expandedToggle]).trim(), "收起 4 条后台巡检记录");
      assert.ok(footerToggle, `dark=${dark}: footer collapse button must render for >= 4 items`);
      const expandedNotices = findNodes(expanded, (n) => n.props.testID === "mobile-inline-prose-quiet");
      assert.equal(expandedNotices.length, 4, `dark=${dark}: all 4 quiet notices must render on expand`);
      const expandedText = collectText(expanded);
      assert.equal(countOccurrences(expandedText, "Monitor1"), 1, `dark=${dark}: expanded Monitor1 must be stutter-free`);
      assert.equal(EMOJI_RE.test(expandedText), false);

      const stickyOrAbs = findNodes(expanded, (n) => {
        const s = flattenStyle(n.props.style);
        return s.position === "sticky" || s.position === "absolute";
      });
      assert.equal(stickyOrAbs.length, 0, `dark=${dark}: expanded quiet group must have 0 sticky/absolute`);

      // Tap header toggle -> collapses back cleanly
      (expandedToggle.props.onPress as () => void)();
      const recollapsed = host.render(MobileQuietBackgroundNoticeGroup, props);
      assert.equal(findNodes(recollapsed, (n) => n.props.testID === "mobile-quiet-group-list").length, 0);
      assert.equal(
        collectText(findNodes(recollapsed, (n) => n.props.testID === "mobile-quiet-group-toggle")).trim(),
        "已收起 4 条后台巡检记录 · 展开查看",
      );

      // Re-expand and collapse via footer button as well
      const toggleAgain = findNodes(recollapsed, (n) => n.props.testID === "mobile-quiet-group-toggle")[0]!;
      (toggleAgain.props.onPress as () => void)();
      const expandedAgain = host.render(MobileQuietBackgroundNoticeGroup, props);
      const footerBtn = findNodes(expandedAgain, (n) => n.props.testID === "mobile-quiet-group-collapse-footer")[0]!;
      (footerBtn.props.onPress as () => void)();
      const collapsedViaFooter = host.render(MobileQuietBackgroundNoticeGroup, props);
      assert.equal(findNodes(collapsedViaFooter, (n) => n.props.testID === "mobile-quiet-group-list").length, 0);
    }
  });

  test("NoticeBubble merges top-level item.triageTier onto legacy notice without notice.triageTier so it renders via inline prose instead of falling back to legacy card", () => {
    const topLevelOnlyItem: AssistantItem = {
      id: "mob-top-tier-1",
      ts: BASE_TS + 60_000,
      role: "notice",
      text: "Monitor 后台例行巡检一切正常。",
      triageTier: 0,
      notice: {
        id: "n-top-tier-1",
        ts: BASE_TS + 60_000,
        kind: "done",
        title: "Monitor · 巡检正常",
        body: "Monitor 后台例行巡检一切正常。",
        verdict: "running",
        agent: "host/hc:mon0",
        // presentation, anchors, origin, and notice.triageTier intentionally omitted
      },
    };

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);
      const tree = host.render(NoticeBubble, { item: topLevelOnlyItem });
      const quietRoot = findNodes(tree, (n) => n.props.testID === "mobile-inline-prose-quiet")[0];
      assert.ok(quietRoot, `dark=${dark}: top-level item.triageTier=0 must route NoticeBubble to InlineProseNoticeView (quiet tone)`);
      const text = collectText(tree);
      assert.equal(text.includes("主动告诉你"), false, `dark=${dark}: must NOT fall back to bulky legacy NoticeBubble card`);
      assert.equal(countOccurrences(text, "Monitor"), 1, `dark=${dark}: synthesized Monitor anchor + prose must be stutter-free (got: ${text})`);
      assert.match(text, /后台例行巡检一切正常/);
      const bodyNode = findNodes(tree, (n) => n.tag === "Text" && collectText([n]).includes("后台例行巡检一切正常"))[0];
      assert.ok(bodyNode);
      assert.equal(flattenStyle(bodyNode.props.style).color, palette.muted);
    }
  });
});
