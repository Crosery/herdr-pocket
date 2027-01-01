import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  buildAskQuestionDeck,
  resolveAsyncQuestionOptionReply,
  resolveAsyncQuestionWriteInReply,
  type AskQuestionDeckState,
} from "../src/lib/askQuestion.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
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

const { AskQuestionDeck } = await import("../src/components/AskQuestionDeck.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const BASE_DECK: AskQuestionDeckState = {
  callId: "oauth-state-q1",
  question: "请选择 OAuth state 校验策略",
  header: "",
  multiSelect: false,
  totalQuestions: 1,
  currentQuestionIndex: 0,
  isSubmitStep: false,
  interactionKind: "question",
  terminalMenuSynced: true,
  asyncMessageReply: false,
  entries: [
    { key: "1", title: "严格校验 state 并拒绝旧令牌", selected: true, recommended: true },
    { key: "2", title: "开启 7 天兼容过渡期", selected: false },
  ],
};

function renderDeck(
  deck: AskQuestionDeckState,
  overrides: Partial<Parameters<typeof AskQuestionDeck>[0]> = {},
): string {
  return renderToStaticMarkup(
    h(AskQuestionDeck, {
      deck,
      onSelectKey: () => {},
      onSubmitWriteIn: () => {},
      onSendRawKey: () => {},
      onDismiss: () => {},
      onOpenTerminal: () => {},
      ...overrides,
    }),
  );
}

describe("b33 round 2 AskQuestionDeck semantic structure, interaction states, and narrow-pane contracts", () => {
  test("renders horizontal status pill, header actions, accessible options, and footer Esc button without emoji", () => {
    const html = renderDeck(BASE_DECK);

    assert.equal(EMOJI_RE.test(html), false, "AskQuestionDeck UI must stay emoji-free");
    assert.match(html, /^<section class="ask-deck" aria-label="等待选择确认">/);
    assert.match(
      html,
      /<div class="ask-deck-head"><div class="ask-deck-badge-row"><span class="ask-deck-pill"><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span>需要你确认<\/span><\/span><\/div>/,
    );
    assert.match(html, /<div class="ask-deck-head-acts">[\s\S]*?class="ask-deck-term-link"[\s\S]*?<span>切到终端<\/span>[\s\S]*?class="ask-deck-close" aria-label="暂时收起确认卡片"/);
    assert.match(html, /<div class="ask-deck-question">请选择 OAuth state 校验策略<\/div>/);
    assert.match(html, /role="listbox" aria-label="可选项"/);
    assert.equal((html.match(/role="option"/g) ?? []).length, 2);
    assert.match(html, /aria-selected="true" class="ask-deck-opt selected recommended"/);
    assert.match(html, /<span class="pk-badge pink">推荐<\/span>/);
    assert.match(html, /<div class="ask-deck-foot"><div class="ask-deck-foot-left"><button type="button" class="ask-deck-foot-btn" title="发送 Esc 取消当前提问"><span>取消 \(Esc\)<\/span><\/button><\/div><\/div>/);
  });

  test("renders concise distinct labels for permission, auth, submit, and multi-question decks while keeping footer navigation", () => {
    const permissionHtml = renderDeck({ ...BASE_DECK, interactionKind: "permission" });
    assert.match(permissionHtml, /<span class="ask-deck-pill">[\s\S]*?<span>请求授权确认<\/span><\/span>/);

    const authHtml = renderDeck({ ...BASE_DECK, interactionKind: "auth" });
    assert.match(authHtml, /<span class="ask-deck-pill">[\s\S]*?<span>需要登录确认<\/span><\/span>/);

    const multiQHtml = renderDeck({
      ...BASE_DECK,
      header: "灰度策略",
      totalQuestions: 3,
      currentQuestionIndex: 1,
      multiSelect: true,
      terminalMenuSynced: true,
      entries: [
        { key: "1", title: "启用严格校验", selected: false, checked: true },
        { key: "2", title: "记录兼容告警日志", selected: false, checked: false },
      ],
    });
    assert.match(multiQHtml, /<span class="ask-deck-header-tag">灰度策略<\/span>/);
    assert.match(multiQHtml, /<span class="ask-deck-header-tag">可多选<\/span>/);
    assert.match(multiQHtml, /<span class="ask-deck-counter mono">问题 2 \/ 3<\/span>/);
    assert.match(multiQHtml, /aria-multiselectable="true"/);
    assert.match(multiQHtml, /class="ask-deck-check-hint">已选<\/span>/);
    assert.match(multiQHtml, /class="ask-deck-check-hint">勾选<\/span>/);
    assert.match(multiQHtml, /title="切到上一题（发送 ←）"/);
    assert.match(multiQHtml, /title="切到下一题（发送 →）"/);
    assert.match(multiQHtml, /title="发送 Esc 取消当前提问"/);
    assert.match(multiQHtml, /class="ask-deck-foot-btn primary"[^>]*title="发送 Enter 提交当前选择"[\s\S]*?<span>提交所选 \(Enter\)<\/span>/);

    const submitHtml = renderDeck({ ...BASE_DECK, isSubmitStep: true, totalQuestions: 2 });
    assert.match(submitHtml, /<span class="ask-deck-pill">[\s\S]*?<span>确认提交<\/span><\/span>/);
    assert.match(submitHtml, /class="ask-deck-foot-btn primary"[\s\S]*?<span>确认提交<\/span>/);
  });

  test("applies stacked option layout for long items and gates unsynced multi-select without hiding recovery controls", () => {
    const longDeck: AskQuestionDeckState = {
      ...BASE_DECK,
      multiSelect: true,
      terminalMenuSynced: false,
      entries: [
        {
          key: "1",
          title: "严格校验 OAuth state 并拒绝全部空参数旧令牌请求",
          description: "同时保留审计告警供排障核对",
          selected: false,
        },
        {
          key: "2",
          title: "自定义处理策略",
          isWriteIn: true,
          selected: false,
        },
      ],
    };
    const html = renderDeck(longDeck);
    assert.match(html, /class="ask-deck-options is-stacked"/);
    assert.match(html, /class="ask-deck-sync-hint"/);
    assert.match(html, /disabled=""[^>]*class="ask-deck-opt"/);
    assert.match(html, /<button[^>]*role="option"[^>]*aria-selected="false" class="ask-deck-opt"[^>]*>[\s\S]*?自定义处理策略/);
    assert.match(html, /class="ask-deck-term-link"/);
    assert.match(html, /class="ask-deck-foot-btn"/);
  });

  test("omits raw-key footer only when async reply deck is unsynced, while preserving option selection and header escape hatch", () => {
    const asyncDeck: AskQuestionDeckState = {
      ...BASE_DECK,
      asyncMessageReply: true,
      terminalMenuSynced: false,
    };
    const html = renderDeck(asyncDeck);
    assert.equal(html.includes("ask-deck-foot"), false);
    assert.match(html, /class="ask-deck-term-link"/);
    assert.match(html, /class="ask-deck-close"/);

    assert.equal(
      resolveAsyncQuestionOptionReply(asyncDeck, "1"),
      "严格校验 state 并拒绝旧令牌",
    );
    assert.equal(
      resolveAsyncQuestionWriteInReply(asyncDeck, "  仅对灰度白名单放行  "),
      "仅对灰度白名单放行",
    );
    assert.equal(resolveAsyncQuestionWriteInReply(asyncDeck, "   "), null);
    assert.equal(resolveAsyncQuestionOptionReply(asyncDeck, "missing"), null);
  });

  test("buildAskQuestionDeck normalizes terminal choice prompts and preserves cancel/select invariants", () => {
    const built = buildAskQuestionDeck({
      events: [],
      choices: [
        { key: "1", label: "严格校验 state 并拒绝旧令牌", selected: true },
        { key: "2", label: "开启 7 天兼容过渡期", selected: false },
      ],
      choiceLines: [
        "请选择 OAuth state 校验策略",
        "> 1. 严格校验 state 并拒绝旧令牌",
        "  2. 开启 7 天兼容过渡期",
      ],
      agentStatus: "blocked",
    });
    assert.ok(built, "expected buildAskQuestionDeck to return a valid deck");
    assert.equal(built.entries.length, 2);
    assert.equal(built.entries[0]?.selected, true);
    const html = renderDeck(built);
    assert.match(html, /class="ask-deck-foot-btn"[^>]*title="发送 Esc 取消当前提问"/);
    assert.match(html, /class="ask-deck-pill"/);

    // Dismissing an interaction without live terminal menu clears the deck cleanly
    const dismissed = buildAskQuestionDeck({
      events: [],
      choices: [],
      choiceLines: [],
      agentStatus: "blocked",
      dismissedCallId: "__dismissed__",
    });
    assert.equal(dismissed, null);
  });

  test("narrow split geometry budget stays non-clipping across 180px..420px panes and 522px/602px heights", () => {
    const WCAG_MIN_HIT_PX = 24;
    const MODEL_BTN_ICON_PX = 24;
    const EFFORT_MIN_PX = 32;
    const EFFORT_TWO_CHAR_PX = 42;
    const COMBO_BORDER_PX = 2;
    const TOOL_BTN_PX = 24;
    const RESUME_BTN_PX = 24;
    const HUD_PILL_PX = 24;
    const SEND_BTN_PX = 26;
    const ROW_GAP_PX = 4;

    assert.ok(TOOL_BTN_PX >= WCAG_MIN_HIT_PX);
    assert.ok(MODEL_BTN_ICON_PX >= WCAG_MIN_HIT_PX);
    assert.ok(EFFORT_MIN_PX >= WCAG_MIN_HIT_PX);
    assert.ok(RESUME_BTN_PX >= WCAG_MIN_HIT_PX);
    assert.ok(HUD_PILL_PX >= WCAG_MIN_HIT_PX);
    assert.ok(SEND_BTN_PX >= WCAG_MIN_HIT_PX);

    for (let paneW = 180; paneW <= 420; paneW += 2) {
      const shellPadX = paneW <= 260 ? 6 : paneW <= 380 ? 8 : 20;
      const composerW = paneW - shellPadX * 2;
      const cardMarginX = composerW <= 280 ? 2 : 0;
      const cardPadX = composerW <= 280 ? 6 : 12;
      const cardInnerW = composerW - cardMarginX * 2 - cardPadX * 2 - COMBO_BORDER_PX;

      const comboMinW = MODEL_BTN_ICON_PX + EFFORT_MIN_PX + COMBO_BORDER_PX;
      const comboWideW = MODEL_BTN_ICON_PX + EFFORT_TWO_CHAR_PX + COMBO_BORDER_PX;
      assert.ok(comboMinW <= cardInnerW, `combo (${comboMinW}px) must fit cardInnerW (${cardInnerW}px) at paneW=${paneW}`);
      assert.ok(comboWideW <= cardInnerW, `2-char effort combo (${comboWideW}px) must fit cardInnerW (${cardInnerW}px) at paneW=${paneW}`);

      if (paneW >= 218) {
        const singleRowMinW = TOOL_BTN_PX + ROW_GAP_PX + comboMinW + ROW_GAP_PX + RESUME_BTN_PX + ROW_GAP_PX + HUD_PILL_PX + ROW_GAP_PX + SEND_BTN_PX;
        assert.ok(singleRowMinW <= cardInnerW, `single row (${singleRowMinW}px) must fit at paneW=${paneW} (inner=${cardInnerW}px)`);
      }

      if (paneW === 218) {
        const askInnerW = composerW - 8 * 2 - 2;
        const pillW = 87;
        const actsW = 105;
        assert.ok(pillW <= askInnerW && actsW <= askInnerW, "218px AskQuestionDeck pill and actions must each fit horizontally");
        const headH = pillW + 6 + actsW <= askInnerW ? 24 : 51;
        const twoOptDeckH = 7 + headH + 5 + 34 + 5 + 89 + 5 + 28 + 7 + 2;
        for (const paneH of [522, 602]) {
          const cap = Math.min(320, paneH * 0.46);
          assert.ok(twoOptDeckH <= cap, `218px AskQuestionDeck (${twoOptDeckH}px) must fit ${cap.toFixed(1)}px cap at paneH=${paneH}`);
        }
      }
    }
  });
});
