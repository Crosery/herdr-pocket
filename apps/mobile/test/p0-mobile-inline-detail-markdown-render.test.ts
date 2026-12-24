/**
 * Permanent P0 Mobile Regression Suite (v0.3.46-beta.14 Track 5 — TICK-B14-HUMAN-DAILY-BRIEFING):
 * - Compiles and genuinely renders `<NoticeBubble />` via `_tsxRenderHelper.mjs` in BOTH Light
 *   and Dark themes.
 * - Verifies BOTH:
 *   1. Legacy persisted notices with `**bold**`, `` `code` ``, `[label](https://...)`, adversarial
 *      `[label](javascript:...)`, and truncated unclosed `**` inside `collapsibleDetails` render
 *      styled bold (`fonts.bodySemi` + `p.ink`), mono code, and clean link spans with ZERO literal
 *      `**` asterisks and strict rejection of `javascript:` / `data:` URLs.
 *   2. Full 6-paragraph multi-item Markdown calendar briefings render ALL 5 items intact inside
 *      `mobile-inline-prose-normal` with calm non-red dot (`palette.mint`, NOT `palette.error`),
 *      styled bold spans, and ZERO shredded `mobile-inline-detail-list` bullets.
 *   3. Contrast check: failed/urgent calendar alerts still render `mobile-inline-prose-urgent` with
 *      `palette.error` dot.
 *   4. Zero emojis, zero raw `#fff/#000`, zero `position: "sticky" | "absolute"`.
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

const HOST_KEY = "__HP_MOBILE_B14_BRIEFING_MD_HOST__";
const LINK_BUS_KEY = "__HP_MOBILE_B14_LINKING_BUS__";
const host = createInteractiveReactHost();
const openedUrls: string[] = [];
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[LINK_BUS_KEY] = openedUrls;

installMobileTsxHooks({
  namespace: "hp-b14-briefing-md-mobile",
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
      export const Linking = {
        openURL: async (url) => {
          globalThis.${LINK_BUS_KEY}.push(url);
          return true;
        },
      };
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
      export function useLive(sel) {
        const state = { agents: {} };
        return sel ? sel(state) : state;
      }
      useLive.getState = () => ({ agents: {} });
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

const { fonts, makePalette } = await import("../src/theme/tokens.ts");
const { parseMobileInlineMarkdownRuns } = await import("../src/lib/assistantInlineProse.ts");
const { NoticeBubble } = await import("../src/components/notice.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RAW_HEX_BW_RE = /#(?:fff|ffffff|000|000000)\b/i;
const BASE_TS = Date.parse("2026-12-24T09:41:00+08:00");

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

describe("P0 Track 5 Mobile: InlineDetailCard Markdown Rendering & Calm Full Calendar Briefings", () => {
  test("parseMobileInlineMarkdownRuns formats bold/code/https links and strictly rejects javascript:/data: URLs", () => {
    const runs = parseMobileInlineMarkdownRuns(
      "1. **OpenAI Pro 周额度已经耗尽**，`quota_guard` 见 [说明](https://pocket.example.com/quota) 和 [脚本](javascript:alert(1)) 及 [数据](data:text/html,x)",
    );
    assert.ok(runs.some((r) => r.kind === "bold" && r.text === "OpenAI Pro 周额度已经耗尽"));
    assert.ok(runs.some((r) => r.kind === "code" && r.text === "quota_guard"));
    assert.ok(runs.some((r) => r.kind === "link" && r.text === "说明" && r.href === "https://pocket.example.com/quota"));
    assert.equal(runs.some((r) => r.href && !/^https?:\/\//i.test(r.href)), false);
    assert.ok(runs.some((r) => r.kind === "text" && r.text === "脚本"));
    assert.ok(runs.some((r) => r.kind === "text" && r.text === "数据"));
    assert.equal(runs.map((r) => r.text).join("").includes("javascript:"), false);
    assert.equal(runs.map((r) => r.text).join("").includes("data:text/html"), false);

    // QA P1-2(a): single asterisk inside bold (`**2 * 3 = 6**`)
    const starBold = parseMobileInlineMarkdownRuns("公式 **2 * 3 = 6** 成立");
    assert.ok(starBold.some((r) => r.kind === "bold" && r.text === "2 * 3 = 6"));
    assert.equal(starBold.map((r) => r.text).join("").includes("**"), false);

    // QA P1-2(b): balanced parens inside https URL & zero orphan `)` after rejected javascript:alert(1)
    const parenRuns = parseMobileInlineMarkdownRuns("见 [词条](https://en.wikipedia.org/wiki/Foo_(bar)) 与 [拦截](javascript:alert(1)) 完");
    assert.ok(
      parenRuns.some((r) => r.kind === "link" && r.text === "词条" && r.href === "https://en.wikipedia.org/wiki/Foo_(bar)"),
    );
    assert.equal(parenRuns.some((r) => r.href?.startsWith("javascript:")), false);
    assert.equal(parenRuns.map((r) => r.text).join(""), "见 词条 与 拦截 完", "no orphan ')' left after javascript:alert(1)");

    // QA P1-2(c): unclosed `**` before link and across multiline prose
    const preLink = parseMobileInlineMarkdownRuns("1. **OpenAI Pro [查看](https://pocket.example.com/status)");
    assert.ok(preLink.some((r) => r.kind === "bold" && r.text.includes("OpenAI Pro")));
    assert.ok(preLink.some((r) => r.kind === "link" && r.text === "查看" && r.href === "https://pocket.example.com/status"));
    assert.equal(preLink.map((r) => r.text).join("").includes("**"), false);

    const multiUnclosed = parseMobileInlineMarkdownRuns("1. **首行未闭合\n2. **次行闭合**");
    assert.ok(multiUnclosed.some((r) => r.kind === "bold" && r.text === "首行未闭合"));
    assert.ok(multiUnclosed.some((r) => r.kind === "bold" && r.text === "次行闭合"));
    assert.equal(multiUnclosed.map((r) => r.text).join("").includes("**"), false);
  });

  test("NoticeBubble renders detail Markdown without raw ** and keeps full multi-paragraph calendar briefings calm in Light & Dark", () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);

      // 1) Legacy persisted notice with Markdown inside collapsibleDetails
      host.reset();
      host.setDark(dark);
      const legacyNotice: Notice = {
        id: "m-b14-legacy-md",
        ts: BASE_TS,
        kind: "reminder",
        taskId: "task-mob-legacy",
        verdict: "ok",
        triageTier: 1,
        presentation: "inline_prose",
        title: "日历任务 · 历史归档简报",
        body: "历史归档简报摘要，保留三条明细供核查。",
        anchors: [
          { id: "t-leg", label: "历史简报", status: "info", targetKind: "task", targetId: "task-mob-legacy" },
        ],
        collapsibleDetails: [
          {
            id: "md-1",
            label: "进展",
            status: "info",
            summary: "1. **OpenAI Pro 周额度已经耗尽**，触发 `quota_guard` 冷却，详见 [配额说明](https://pocket.example.com/quota)",
          },
          {
            id: "md-2",
            label: "详情",
            status: "info",
            summary: "校验 [拦截项](javascript:alert(1)) 不泄露脚本地址。",
          },
          {
            id: "md-3",
            label: "补充",
            status: "info",
            summary: "2. **社区关注流拉取受限，已自动回退只读缓存…",
          },
        ],
      };

      const legacyTree = host.render(NoticeBubble, { item: makeItem("it-leg", legacyNotice), onOpenTask: () => {} });
      const legacyText = collectText(legacyTree);
      assert.equal(legacyText.includes("**"), false, `dark=${dark}: 0 literal ** in legacy detail card`);
      assert.equal(legacyText.includes("javascript:"), false, `dark=${dark}: javascript: scheme must never leak`);
      assert.equal(EMOJI_RE.test(legacyText), false, `dark=${dark}: 0 emojis`);

      const detailList = findNodes(legacyTree, (n) => n.props.testID === "mobile-inline-detail-list")[0];
      assert.ok(detailList);
      const textNodes = findNodes([detailList], (n) => n.tag === "Text");
      const boldNodes = textNodes.filter((n) => {
        const s = flattenStyle(n.props.style);
        return s.fontFamily === fonts.bodySemi && s.color === palette.ink;
      });
      assert.ok(
        boldNodes.some((n) => collectText([n]).includes("OpenAI Pro 周额度已经耗尽")),
        `dark=${dark}: bold detail span must use fonts.bodySemi + p.ink`,
      );
      assert.ok(
        boldNodes.some((n) => collectText([n]).includes("社区关注流拉取受限")),
        `dark=${dark}: truncated unclosed bold detail must still style cleanly`,
      );
      const codeNodes = textNodes.filter((n) => {
        const s = flattenStyle(n.props.style);
        return s.fontFamily === fonts.mono && s.backgroundColor === palette.surface2;
      });
      assert.ok(
        codeNodes.some((n) => collectText([n]).includes("quota_guard")),
        `dark=${dark}: inline code detail span must use fonts.mono + p.surface2`,
      );
      const linkNodes = textNodes.filter((n) => flattenStyle(n.props.style).color === palette.accentText);
      const safeLinkNode = linkNodes.find((n) => collectText([n]).includes("配额说明"));
      assert.ok(safeLinkNode, `dark=${dark}: safe https link label must render cleanly`);
      assert.equal(typeof safeLinkNode.props.onPress, "function", `dark=${dark}: safe https link must have onPress`);
      openedUrls.length = 0;
      (safeLinkNode.props.onPress as () => void)();
      assert.deepEqual(openedUrls, ["https://pocket.example.com/quota"], `dark=${dark}: tapping safe link must invoke Linking.openURL`);

      const rejectedLinkNode = textNodes.find((n) => collectText([n]) === "拦截项");
      assert.ok(rejectedLinkNode, `dark=${dark}: rejected javascript: link must still display plain label`);
      assert.equal(rejectedLinkNode.props.onPress, undefined, `dark=${dark}: rejected javascript: link must have NO onPress`);
      assert.equal(legacyText.includes("拦截项)"), false, `dark=${dark}: zero orphan ')' after rejected javascript:alert(1)`);

      // 2) New full multi-paragraph Markdown calendar briefing with `## ` / `### ` headings -> calm dot, 0 raw `#`, all 5 items intact
      host.reset();
      host.setDark(dark);
      const fullBriefing: Notice = {
        id: "m-b14-full-briefing",
        ts: BASE_TS + 60_000,
        kind: "reminder",
        taskId: "task-mob-brief",
        verdict: "ok",
        triageTier: 1,
        presentation: "inline_prose",
        title: "日历任务 · 早报：行业动态与社区热帖",
        body: [
          "## 今日要点",
          "",
          "### 行业动态",
          "1. **边缘推理引擎发布低显存量化更新**，详见 [发布说明](https://pocket.example.com/news/edge-quant)。",
          "",
          "2. **云服务昨晚 500 故障复盘公开**，根因为灰度回滚顺序反转。",
          "",
          "3. **开源构建工具链上线增量校验**，通过 `cache_digest_v2` 提速。",
          "",
          "4. **开发者讨论多模型切流实践**，优先用本地小模型承接摘要。",
          "",
          "5. **跨端 WebView 修复深色模式闪烁**，随下个小版本发布。",
        ].join("\n"),
        anchors: [
          { id: "t-full", label: "日历任务", status: "done", targetKind: "task", targetId: "task-mob-brief" },
        ],
      };

      const fullTree = host.render(NoticeBubble, { item: makeItem("it-full", fullBriefing), onOpenTask: () => {} });
      const fullText = collectText(fullTree);
      assert.equal(fullText.includes("**"), false, `dark=${dark}: 0 literal ** in full briefing`);
      assert.equal(/(?:^|\n)\s*#{1,6}\s+/.test(fullText), false, `dark=${dark}: 0 raw markdown heading '#' markers in full briefing`);
      assert.equal(fullText.includes("## "), false, `dark=${dark}: 0 literal '## ' in full briefing`);
      assert.equal(fullText.includes("### "), false, `dark=${dark}: 0 literal '### ' in full briefing`);
      const fullBoldNodes = findNodes(fullTree, (n) => n.tag === "Text" && flattenStyle(n.props.style).fontFamily === fonts.bodyBold);
      assert.ok(fullBoldNodes.some((n) => collectText([n]) === "今日要点"), `dark=${dark}: '## 今日要点' must render bold`);
      assert.ok(fullBoldNodes.some((n) => collectText([n]) === "行业动态"), `dark=${dark}: '### 行业动态' must render bold`);
      assert.equal(EMOJI_RE.test(fullText), false, `dark=${dark}: 0 emojis in full briefing`);
      assert.equal(
        findNodes(fullTree, (n) => n.props.testID === "mobile-inline-prose-normal").length,
        1,
        `dark=${dark}: normal daily briefing must render with calm mobile-inline-prose-normal tone`,
      );
      assert.equal(
        findNodes(fullTree, (n) => n.props.testID === "mobile-inline-prose-urgent").length,
        0,
        `dark=${dark}: normal daily briefing must NOT render urgent red tone`,
      );
      assert.equal(
        findNodes(fullTree, (n) => n.props.testID === "mobile-inline-detail-list").length,
        0,
        `dark=${dark}: full briefing must NOT emit shredded detail rows`,
      );
      const fullDots = findNodes(fullTree, (n) => {
        const s = flattenStyle(n.props.style);
        return s.width === 7 && s.height === 7 && s.borderRadius === 4;
      });
      assert.equal(fullDots.length, 1);
      assert.equal(
        flattenStyle(fullDots[0]!.props.style).backgroundColor,
        palette.mint,
        `dark=${dark}: calm done briefing dot must use palette.mint, NOT palette.error`,
      );
      for (const snippet of [
        "边缘推理引擎发布低显存量化更新",
        "云服务昨晚 500 故障复盘公开",
        "开源构建工具链上线增量校验",
        "开发者讨论多模型切流实践",
        "跨端 WebView 修复深色模式闪烁",
      ]) {
        assert.ok(fullText.includes(snippet), `dark=${dark}: full briefing must preserve "${snippet}"`);
      }

      // 3) Contrast: failed calendar alert retains urgent red dot
      host.reset();
      host.setDark(dark);
      const errBriefing: Notice = {
        id: "m-b14-err-briefing",
        ts: BASE_TS + 120_000,
        kind: "reminder",
        taskId: "task-mob-err",
        verdict: "failed",
        triageTier: 2,
        urgent: true,
        presentation: "inline_prose",
        title: "日历任务出错 · 早报",
        body: "日历任务到点自动检查时出错：上游接口超时。",
      };
      const errTree = host.render(NoticeBubble, { item: makeItem("it-err", errBriefing), onOpenTask: () => {} });
      assert.equal(findNodes(errTree, (n) => n.props.testID === "mobile-inline-prose-urgent").length, 1);

      // 4) Zero sticky/absolute positioning & zero raw #fff/#000 styles across rendered trees
      for (const tree of [legacyTree, fullTree, errTree]) {
        const badPos = findNodes(tree, (n) => {
          const s = flattenStyle(n.props.style);
          return s.position === "sticky" || s.position === "absolute";
        });
        assert.equal(badPos.length, 0, `dark=${dark}: zero sticky/absolute positioning`);
        const rawBw = findNodes(tree, (n) => {
          const s = flattenStyle(n.props.style);
          return Object.values(s).some((v) => typeof v === "string" && RAW_HEX_BW_RE.test(v));
        });
        assert.equal(rawBw.length, 0, `dark=${dark}: zero raw #fff/#000 inline styles`);
      }
    }
  });
});
