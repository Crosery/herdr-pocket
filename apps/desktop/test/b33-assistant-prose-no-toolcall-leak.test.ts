/**
 * B33 P0 real Headless Chrome regression suite:
 *  1. Main assistant chat bubbles (`AssistantBubble` / `AssistantProseBody`) NEVER render raw
 *     `{"tool_calls":[...]}` JSON (settled history, mixed prose + JSON, or active streaming).
 *  2. Top of `.asst-chat-scroll` beneath the centered assistant avatar header (`.asst-avatar-stage.is-stage`)
 *     keeps clean safe top clearance at `scrollTop = 0` and covers the top subpixel seam cleanly with
 *     `.asst-stage-lower::before` (`top <= -2px`, smooth multi-stop linear-gradient fade) when scrolled,
 *     never slicing text horizontally right beneath the assistant's name in Light or Dark mode.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  SANITIZED_TOOL_CALL_ONLY_PLACEHOLDER,
  sanitizeAssistantBubbleText,
} from "../src/lib/assistantProseSanitizer.ts";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantBubble } from "/src/views/AssistantView.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/assistant-call.css";
import "/src/styles/assistant-stage-clearance.css";

const LEAKED_RAW_JSON = JSON.stringify({
  tool_calls: [
    {
      name: "reply_feishu_group",
      input: {
        chatId: "oc_demo_group_18",
        confirmed: true,
        connectorId: "conn_demo_01",
        text: "大家好，我是小羊。",
      },
    },
  ],
});

const ITEMS = [
  {
    id: "m1",
    ts: 1700000001000,
    role: "assistant",
    via: "text",
    text: "第一段顶部消息：用于验证滚动到顶部时内容完全位于头像浮头安全顶距与柔和淡出区之下，不被水平裁切。\n\n第二段较长正文：在真实桌面窗口里，当对话继续往下滚动时，顶部的柔和渐变遮罩必须无缝衔接至头像下方空白区，不能留出 1px 亚像素黑线把文字拦腰截断。",
  },
  {
    id: "m2",
    ts: 1700000002000,
    role: "user",
    via: "text",
    text: "你去群里面打个招呼吧",
  },
  {
    id: "m3",
    ts: 1700000003000,
    role: "assistant",
    via: "text",
    text: "你是说去「bot to bot 协作」那个群吗？确认一下我就去打个招呼。",
  },
  {
    id: "m4",
    ts: 1700000004000,
    role: "user",
    via: "text",
    text: "是的",
  },
  {
    id: "m5",
    ts: 1700000005000,
    role: "assistant",
    via: "text",
    text: LEAKED_RAW_JSON,
  },
  {
    id: "m6",
    ts: 1700000006000,
    role: "assistant",
    via: "text",
    text: "好的，正在帮你处理。 " + LEAKED_RAW_JSON,
  },
  {
    id: "m7",
    ts: 1700000007000,
    role: "assistant",
    via: "text",
    streaming: true,
    text: LEAKED_RAW_JSON,
  },
  ...Array.from({ length: 12 }, (_, idx) => ({
    id: "pad_" + idx,
    ts: 1700000010000 + idx * 1000,
    role: idx % 2 === 0 ? "user" : "assistant",
    via: "text",
    text: "填充会话段落 #" + (idx + 1) + "：用于产生足够滚动高度以检验中段滚动时的顶部渐隐遮罩衔接效果。",
  })),
];

const root = createRoot(document.getElementById("test"));

function StageFixture() {
  return h(
    "div",
    { className: "v3-assistant-stage is-centered-dot", style: { width: "100vw", height: "100vh", display: "flex", flexDirection: "column" } },
    h(
      "div",
      { className: "v3-asst-body is-centered", "data-phone-dock": "closed", style: { flex: 1, minHeight: 0, display: "flex" } },
      h(
        "main",
        { className: "v3-asst-center", style: { flex: 1, minWidth: 0, display: "flex", justifyContent: "center" } },
        h(
          "div",
          {
            className: "assistant-pane-root is-full-stage is-dot-stage",
            "data-chatui-parity": "1",
            "data-conversation": "main",
            style: { display: "flex", flexDirection: "column", height: "100%", width: "100%", maxWidth: "840px" },
          },
          h(
            "div",
            { className: "asst-avatar-stage is-stage", "data-testid": "stage-avatar-header" },
            h(
              "div",
              { className: "asst-dot-mascot-anchor" },
              h("div", { className: "asst-bighead-frame", style: { width: "58px", height: "58px", borderRadius: "50%" } }),
              h("div", { className: "asst-stage-caption" }, h("span", null, "小羊")),
            ),
          ),
          h(
            "div",
            { className: "asst-stage-lower", "data-stage-layout": "thread", "data-testid": "assistant-stage-lower" },
            h(
              "div",
              { className: "chat-scroll asst-chat-scroll", "data-testid": "assistant-scroll" },
              h(
                "div",
                { className: "asst-chat-column" },
                ITEMS.map((item) =>
                  h(AssistantBubble, {
                    key: item.id,
                    item,
                    isTurnActive: Boolean(item.streaming),
                    onOpenAgent: () => {},
                    onError: () => {},
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

window.run = (theme) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => root.render(h(ToastProvider, null, h(StageFixture, { key: theme }))));
};

window.inspect = async () => {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const avatar = document.querySelector('[data-testid="stage-avatar-header"]');
  const lower = document.querySelector('[data-testid="assistant-stage-lower"]');
  const scroller = document.querySelector('[data-testid="assistant-scroll"]');
  const firstBubble = scroller.querySelector(".bubble-row");
  const beforeStyle = getComputedStyle(lower, "::before");
  const scrollerStyle = getComputedStyle(scroller);

  // At scrollTop = 0: check top clearance of first message.
  scroller.scrollTop = 0;
  await new Promise((r) => requestAnimationFrame(r));
  const avatarRect = avatar.getBoundingClientRect();
  const lowerRect = lower.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  const firstRectTop = firstBubble.getBoundingClientRect();
  const beforeTopOffset = parseFloat(beforeStyle.top) || 0;
  const beforeHeight = parseFloat(beforeStyle.height) || 0;
  const paddingTop = parseFloat(scrollerStyle.paddingTop) || 0;

  // Scroll mid-thread (reproducing image-18.png scrolled state)
  scroller.scrollTop = 180;
  await new Promise((r) => requestAnimationFrame(r));
  const scrolledTop = scroller.scrollTop;

  const fullText = scroller.textContent || "";
  return {
    hasRawToolCallsText: fullText.includes("tool_calls") || fullText.includes("reply_feishu_group"),
    hasSanitizedMixedProse: fullText.includes("好的，正在帮你处理。"),
    hasPlaceholderForJsonOnly: fullText.includes("已拦截未执行的内部工具调用指令"),
    avatarBottom: Math.round(avatarRect.bottom * 10) / 10,
    lowerTop: Math.round(lowerRect.top * 10) / 10,
    scrollerTop: Math.round(scrollerRect.top * 10) / 10,
    firstBubbleTopAtZero: Math.round(firstRectTop.top * 10) / 10,
    paddingTop: Math.round(paddingTop * 10) / 10,
    beforeTopOffset: Math.round(beforeTopOffset * 10) / 10,
    beforeHeight: Math.round(beforeHeight * 10) / 10,
    beforeBg: beforeStyle.backgroundImage,
    beforePointerEvents: beforeStyle.pointerEvents,
    overlayTopAbsolute: Math.round((lowerRect.top + beforeTopOffset) * 10) / 10,
    scrolledTop,
  };
};
`;

test("sanitizeAssistantBubbleText unit contract: strips raw tool_calls JSON while preserving clean prose", () => {
  const rawOnly = JSON.stringify({
    tool_calls: [{ name: "reply_feishu_group", input: { chatId: "oc_1", text: "hi" } }],
  });
  assert.equal(sanitizeAssistantBubbleText(rawOnly), SANITIZED_TOOL_CALL_ONLY_PLACEHOLDER);
  assert.equal(sanitizeAssistantBubbleText(rawOnly, { streaming: true }), "");
  assert.equal(sanitizeAssistantBubbleText(`已完成。${rawOnly}`), "已完成。");
  assert.equal(sanitizeAssistantBubbleText("普通中文回复"), "普通中文回复");
});

test("real headless Chrome: main assistant bubbles never render raw tool_calls JSON and top fade seals subpixel clip beneath avatar header", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/views/AssistantView.tsx"] }, async (page) => {
    for (const width of [1440, 1280]) {
      await page.setViewport(width, 900);
      for (const theme of ["light", "dark"]) {
        await page.evalJson(`run(${JSON.stringify(theme)})`);
        const res = await page.evalJson("inspect()");
        const tag = `${width}/${theme}`;

        assert.equal(res.hasRawToolCallsText, false, `[${tag}] raw tool_calls JSON must never appear in rendered assistant DOM`);
        assert.equal(res.hasSanitizedMixedProse, true, `[${tag}] normal prose surrounding stripped tool_calls must remain visible`);
        assert.equal(res.hasPlaceholderForJsonOnly, true, `[${tag}] JSON-only legacy item must render calm placeholder`);

        assert.ok(res.paddingTop >= 48, `[${tag}] scroller padding-top (${res.paddingTop}px) must clear top fade cleanly`);
        assert.ok(
          res.firstBubbleTopAtZero >= res.scrollerTop + 48,
          `[${tag}] top message at scrollTop=0 (${res.firstBubbleTopAtZero}) must start cleanly below top fade (${res.scrollerTop + 48})`,
        );
        assert.ok(
          res.beforeTopOffset <= -2,
          `[${tag}] ::before top fade (${res.beforeTopOffset}px) must extend above .asst-stage-lower to eliminate Retina subpixel clip seam`,
        );
        assert.ok(
          res.overlayTopAbsolute > res.avatarBottom,
          `[${tag}] ::before overlay top (${res.overlayTopAbsolute}) must stay strictly below avatar header bottom (${res.avatarBottom})`,
        );
        assert.ok(res.beforeHeight >= 50, `[${tag}] ::before fade height (${res.beforeHeight}px) must provide gentle multi-stop fade`);
        assert.match(res.beforeBg, /linear-gradient\(/, `[${tag}] ::before must render smooth linear-gradient fade`);
        assert.equal(res.beforePointerEvents, "none", `[${tag}] ::before fade overlay must remain pointer-events: none`);
        assert.ok(res.scrolledTop >= 100, `[${tag}] scroller must actually scroll mid-thread to verify scrolled fade state`);
      }
    }
  });
});
