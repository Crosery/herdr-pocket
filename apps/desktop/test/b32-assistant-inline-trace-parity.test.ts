/**
 * Real Headless Chromium + deterministic parity test ensuring Private Assistant's
 * thinking/step fold strip (`已思考` / `已完成 N 步`) matches normal Agent ChatUI's
 * borderless inline fold style (zero chunky full-width outer box), supports smooth
 * streaming prose below it, expands/collapses cleanly, and has zero clipping/occlusion
 * or console/page errors across Light/Dark themes and Wide/Narrow viewports.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { PureAssistantStage } from "/src/components/PureAssistantStage.tsx";
import { settingsStore, liveStore } from "/src/lib/store.ts";
import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
import { skipAssistantStageGuide } from "/src/lib/assistantStageGuide.ts";
import { resetCompactTraceStyleForTest } from "/src/lib/compactTraceMode.ts";
import { mockApi } from "/src/lib/mock.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-call.css";
import "/src/styles/compact-trace.css";
import "/src/styles/chat-tools.css";
import "/src/styles/ui-flagship-polish.css";

const root = createRoot(document.getElementById("test"));

window.run = () => {
  localStorage.clear();
  resetCompactTraceStyleForTest("detailed");
  settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-trace", theme: "light" });
  skipAssistantStageGuide();
  assistantConfigStore.set({ loaded: true, config: mockApi.configView() });
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "viewer-trace": { id: "viewer-trace", name: "Viewer", kind: "viewer", online: true, createdAt: 1, lastSeenAt: Date.now() },
    },
    agents: {},
  });

  const now = Date.now();
  const multiSteps = Array.from({ length: 11 }, (_, idx) => ({
    id: "step-" + idx,
    kind: idx % 2 === 0 ? "read" : "web",
    title: idx % 2 === 0 ? "读取文件 src/trace.ts" : "查阅网页信息",
    detail: "已完成检查 #" + (idx + 1),
    status: "done",
    startedAt: now - 50_000 + idx * 3_000,
    durationMs: 3_000,
  }));

  assistantStore.set({
    loaded: true,
    ready: true,
    busy: false,
    items: [
      { id: "u-1", ts: now - 60_000, role: "user", text: "帮我查一下两个站点的最新动态" },
      {
        id: "a-1",
        ts: now - 24_000,
        role: "assistant",
        text: "两台电脑刚才都正常响应，核心页面已全部核查完成。",
        thinking: "先检查主机在线状态，再核对网页摘要并整理结论。",
        traceSteps: multiSteps,
      },
      { id: "u-2", ts: now - 15_000, role: "user", text: "验证页需要我点一下吗？" },
      {
        id: "a-2",
        ts: now - 8_000,
        role: "assistant",
        text: "需要你自己在窗口里确认一下，我不会绕过人机验证。",
        thinking: "需要向用户明确说明安全边界，并给出可接管窗口的下一步选项。",
        traceSteps: [
          { id: "th-1", kind: "thinking", title: "思考过程", detail: "确认交互安全边界", status: "done", startedAt: now - 15_000, durationMs: 7_000 },
        ],
      },
    ],
  });

  document.documentElement.dataset.calm = "";
  flushSync(() =>
    root.render(
      h(
        Provider,
        null,
        h(
          ToastProvider,
          null,
          h(
            "div",
            { className: "v3", style: { height: "100vh" } },
            h("div", { className: "v3-work" }, h("div", { className: "v3-stage-surface is-assistant-enter" }, h(PureAssistantStage))),
          ),
        ),
      ),
    ),
  );
};
`;

test("Private Assistant thinking/step fold strip matches borderless inline Agent ChatUI style across Light/Dark × Wide/Narrow", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/components/PureAssistantStage.tsx"] }, async (page) => {
    const viewports: Array<[number, number]> = [
      [1440, 900],
      [1024, 720],
    ];
    const themes = ["light", "dark"] as const;

    for (const [width, height] of viewports) {
      for (const theme of themes) {
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
        await page.setViewport(width, height);
        await page.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
        await page.evalJson("window.run()");
        await page.waitFor('document.querySelectorAll(\'[data-testid="compact-trace-t3-bar"]\').length >= 2');

        const inspect = await page.evalJson(`(async () => {
          await document.fonts.ready;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
          const scroller = document.querySelector('.asst-chat-scroll');
          const bars = Array.from(document.querySelectorAll('.asst-exec-chain.is-chatui [data-testid="compact-trace-t3-bar"]'));
          const results = [];
          for (const bar of bars) {
            if (scroller) {
              const sr = scroller.getBoundingClientRect();
              const br = bar.getBoundingClientRect();
              const targetDelta = (br.top + br.height / 2) - (sr.top + sr.height / 2);
              scroller.scrollTop = Math.max(0, scroller.scrollTop + targetDelta);
              scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
            } else {
              bar.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            }
            await new Promise(r => requestAnimationFrame(r));
            const cs = getComputedStyle(bar);
            const r = bar.getBoundingClientRect();
            const wrap = bar.closest('.asst-exec-chain');
            const wr = wrap.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const topEl = document.elementFromPoint(cx, cy);
            results.push({
              text: bar.innerText.replace(/\\s+/g, " ").trim(),
              expanded: bar.getAttribute("aria-expanded"),
              borderTop: cs.borderTopWidth,
              borderBottom: cs.borderBottomWidth,
              borderLeft: cs.borderLeftWidth,
              borderRight: cs.borderRightWidth,
              bg: cs.backgroundColor,
              width: Math.round(r.width),
              wrapWidth: Math.round(wr.width),
              inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
              hit: Boolean(topEl && (bar === topEl || bar.contains(topEl))),
              hitBy: topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null",
              cx,
              cy,
            });
          }
          return results;
        })()`);

        assert.equal(inspect.length, 2, `Expected 2 assistant trace bars (${width}x${height} ${theme})`);
        for (const bar of inspect) {
          assert.equal(bar.expanded, "false", "trace strip starts collapsed");
          assert.equal(bar.borderTop, "0px", `borderless top required: ${JSON.stringify(bar)}`);
          assert.equal(bar.borderBottom, "0px", `borderless bottom required: ${JSON.stringify(bar)}`);
          assert.equal(bar.borderLeft, "0px", `borderless left required: ${JSON.stringify(bar)}`);
          assert.equal(bar.borderRight, "0px", `borderless right required: ${JSON.stringify(bar)}`);
          assert.equal(bar.bg, "rgba(0, 0, 0, 0)", `transparent idle background required: ${JSON.stringify(bar)}`);
          assert.ok(
            bar.width < bar.wrapWidth * 0.72,
            `inline compact width required (got ${bar.width}px inside ${bar.wrapWidth}px wrap, not full-width slab)`,
          );
          assert.equal(bar.inside, true, `must not clip viewport: ${JSON.stringify(bar)}`);
          assert.equal(bar.hit, true, `must pass elementFromPoint hit-test: ${JSON.stringify(bar)}`);
        }

        // Click second bar ("已思考") to expand -> verify borderless step cards -> click again to collapse
        const second = inspect[1]!;
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: second.cx, y: second.cy, button: "left", clickCount: 1 });
        }
        await page.waitFor('document.querySelectorAll(\'[data-testid="compact-trace-t3-cards"]\').length === 1');

        const expandedCheck = await page.evalJson(`(() => {
          const bars = document.querySelectorAll('.asst-exec-chain.is-chatui [data-testid="compact-trace-t3-bar"]');
          const card = document.querySelector('.asst-exec-chain.is-chatui .ctv-t3-step-card');
          const cs = card ? getComputedStyle(card) : null;
          return {
            ariaExpanded: bars[1]?.getAttribute("aria-expanded"),
            cardBorderTop: cs?.borderTopWidth ?? null,
            cardBg: cs?.backgroundColor ?? null,
            proseVisible: document.body.innerText.includes("需要你自己在窗口里确认一下"),
          };
        })()`);
        assert.deepEqual(expandedCheck, {
          ariaExpanded: "true",
          cardBorderTop: "0px",
          cardBg: "rgba(0, 0, 0, 0)",
          proseVisible: true,
        });

        // Collapse back cleanly (re-measure button center after expansion shifts scroll/layout)
        const collapsePt = await page.evalJson(`(async () => {
          const bar = document.querySelectorAll('.asst-exec-chain.is-chatui [data-testid="compact-trace-t3-bar"]')[1];
          bar.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          await new Promise(r => requestAnimationFrame(r));
          const r = bar.getBoundingClientRect();
          return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: collapsePt.cx, y: collapsePt.cy, button: "left", clickCount: 1 });
        }
        await page.waitFor('document.querySelectorAll(\'[data-testid="compact-trace-t3-cards"]\').length === 0');
      }
    }

    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});
