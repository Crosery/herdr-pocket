/**
 * Real Headless Chromium E2E Regression Suite for Desktop Neutral Sliding-Thumb
 * Segmented Controls (`ChatTerminalModeSwitch`, `.v3-seg-mini`, `.v3-mode-switch`)
 * and Zero Forced Pink Leaks on Minimal White Light & Dark Themes.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const PROBE_ENTRY = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/onboarding-unified.css";
import "/src/styles/ui-flagship-polish.css";
import { ChatTerminalModeSwitch } from "/src/components/ChatTerminalModeSwitch.tsx";
import { FluidSegThumb } from "/src/components/FluidSegThumb.tsx";
import { applyThemeAttribute } from "/src/lib/store.ts";

const hostEl = document.getElementById("test");
hostEl.style.width = "100vw";
hostEl.style.height = "100vh";
const root = createRoot(hostEl);

function Stage({ locale, paneWidth }) {
  const [mode, setMode] = useState("chat");
  const [group, setGroup] = useState("status");
  const [fileTab, setFileTab] = useState("preview");

  return h("div", {
    className: "v3",
    style: {
      width: "100%",
      height: "100%",
      padding: "20px",
      boxSizing: "border-box",
      background: "var(--page)",
      color: "var(--ink)",
      display: "flex",
      flexDirection: "column",
      gap: "20px",
    },
  },
    // Real pane-head container with container-name: panehead
    h("div", {
      style: { width: paneWidth + "px", maxWidth: "100%", border: "1px solid var(--divider)", borderRadius: "10px", overflow: "hidden" },
    },
      h("div", { className: "v3-pane-head", "data-testid": "probe-pane-head" },
        h("span", { className: "v3-pane-name" }, "Workspace Demo"),
        h("div", { className: "v3-pane-right" },
          h("div", { className: "v3-pane-actions" },
            h(ChatTerminalModeSwitch, {
              mode,
              onChange: setMode,
              chatLabel: locale === "en" ? "Chat" : "对话",
              termLabel: locale === "en" ? "Terminal" : "终端",
              testId: "chat-term-mode-switch",
            }),
          ),
        ),
      ),
    ),

    // Sibling 3-way segmented controls (.v3-seg-mini & .v3-mode-switch)
    h("div", { style: { display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap" } },
      h("div", { className: "v3-seg-mini", "data-fluid-thumb": "1", role: "tablist", "data-testid": "probe-seg-mini" },
        h(FluidSegThumb, { activeKey: group, activeSelector: ".v3-seg-mini-btn.active", insetPx: 0, className: "v3-seg-thumb", testId: "probe-seg-mini-thumb" }),
        ...(["status", "space", "recent"]).map((k) =>
          h("button", {
            key: k,
            type: "button",
            role: "tab",
            "aria-selected": group === k,
            "data-testid": "probe-seg-" + k,
            className: "v3-seg-mini-btn" + (group === k ? " active" : ""),
            onClick: () => setGroup(k),
          }, k === "status" ? "状态" : k === "space" ? "空间" : "最近"),
        ),
      ),
      h("div", { className: "v3-mode-switch", "data-fluid-thumb": "1", role: "group", "data-testid": "probe-file-mode" },
        h(FluidSegThumb, { activeKey: fileTab, activeSelector: ".v3-mode-btn.on", insetPx: 0, className: "v3-seg-thumb", testId: "probe-file-thumb" }),
        ...([["preview", "预览"], ["source", "源码"], ["edit", "编辑"]]).map(([k, label]) =>
          h("button", {
            key: k,
            type: "button",
            "aria-pressed": fileTab === k,
            "data-testid": "probe-file-" + k,
            className: "v3-mode-btn v3-pane-mode-text" + (fileTab === k ? " on" : ""),
            onClick: () => setFileTab(k),
          }, label),
        ),
      ),
    ),

    // Onboarding & chord chrome tokens check (must have ZERO forced pink on Minimal White)
    h("div", { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
      h("button", { type: "button", className: "uof-step-btn is-active", "data-testid": "probe-uof-active" }, "1 连接电脑"),
      h("button", { type: "button", className: "esc-primary-btn", "data-testid": "probe-esc-primary" }, "新建对话"),
      h("span", { className: "scp-pill-count", "data-testid": "probe-scp-count" }, "2/3"),
      h("span", { className: "v3-chord-surface-pill", "data-testid": "probe-chord-pill" }, "工作区"),
    ),
  );
}

function parseRgb(str) {
  const m = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/.exec(str || "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function parseTranslateX(transformStr) {
  if (!transformStr || transformStr === "none") return 0;
  const m2d = /matrix\(([^)]+)\)/.exec(transformStr);
  if (m2d) {
    const parts = m2d[1].split(",").map(Number);
    return Number.isFinite(parts[4]) ? parts[4] : 0;
  }
  const m3d = /matrix3d\(([^)]+)\)/.exec(transformStr);
  if (m3d) {
    const parts = m3d[1].split(",").map(Number);
    return Number.isFinite(parts[12]) ? parts[12] : 0;
  }
  return 0;
}

function nextFrames(n = 3) {
  return new Promise((resolve) => {
    const step = (rem) => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)));
    step(n);
  });
}

function waitThumbSettled(el, targetX) {
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = () => {
      const curX = parseTranslateX(getComputedStyle(el).transform);
      if (Math.abs(curX - targetX) <= 1.2 || performance.now() - start > 600) {
        resolve(curX);
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function checkHitSelf(el) {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return Boolean(hit && (hit === el || el.contains(hit)));
}

window.runProbe = async ({ theme, locale, paneWidth }) => {
  applyThemeAttribute(theme);
  flushSync(() => {
    root.render(h(Stage, { key: theme + "-" + locale + "-" + paneWidth, locale, paneWidth }));
  });
  await document.fonts.ready;
  await nextFrames(4);

  const pill = document.querySelector('[data-testid="chat-term-mode-switch"]');
  const thumb = document.querySelector('[data-testid="chat-term-mode-switch-thumb"]');
  const chatBtn = document.querySelector('[data-testid="chat-term-mode-switch-chat"]');
  const termBtn = document.querySelector('[data-testid="chat-term-mode-switch-term"]');

  const pillRectBefore = pill.getBoundingClientRect();
  const chatRect = chatBtn.getBoundingClientRect();
  const termRect = termBtn.getBoundingClientRect();
  const thumbRectChat = thumb.getBoundingClientRect();
  const thumbCsChat = getComputedStyle(thumb);
  const pillCs = getComputedStyle(pill);
  const chatCs = getComputedStyle(chatBtn);

  const colorAudit = {
    pillBg: parseRgb(pillCs.backgroundColor),
    pillBorder: parseRgb(pillCs.borderTopColor),
    thumbBg: parseRgb(thumbCsChat.backgroundColor),
    thumbBorder: parseRgb(thumbCsChat.borderTopColor),
    activeBtnBg: parseRgb(chatCs.backgroundColor),
    activeBtnColor: parseRgb(chatCs.color),
    uofBg: parseRgb(getComputedStyle(document.querySelector('[data-testid="probe-uof-active"]')).backgroundColor),
    uofColor: parseRgb(getComputedStyle(document.querySelector('[data-testid="probe-uof-active"]')).color),
    escBg: parseRgb(getComputedStyle(document.querySelector('[data-testid="probe-esc-primary"]')).backgroundColor),
    scpBg: parseRgb(getComputedStyle(document.querySelector('[data-testid="probe-scp-count"]')).backgroundColor),
    chordBg: parseRgb(getComputedStyle(document.querySelector('[data-testid="probe-chord-pill"]')).backgroundColor),
  };

  const chatSpan = chatBtn.querySelector("span:not(.term-attn-dot)");
  const termSpan = termBtn.querySelector("span:not(.term-attn-dot)");
  const chatTruncated = chatSpan && getComputedStyle(chatSpan).display !== "none" ? chatSpan.scrollWidth > chatSpan.clientWidth + 1 : false;
  const termTruncated = termSpan && getComputedStyle(termSpan).display !== "none" ? termSpan.scrollWidth > termSpan.clientWidth + 1 : false;

  const animReady = thumb.dataset.anim;
  const transitionProp = thumbCsChat.transitionProperty;
  const txChat = parseTranslateX(thumbCsChat.transform);
  const hitChat = checkHitSelf(chatBtn);
  const hitTerm = checkHitSelf(termBtn);

  // Switch to Terminal and wait deterministically for spring glide to arrive at term button
  termBtn.click();
  await waitThumbSettled(thumb, termBtn.offsetLeft + 1);
  await nextFrames(2);
  const modeAfterTerm = pill.getAttribute("data-mode");
  const pillRectAfterTerm = pill.getBoundingClientRect();
  const thumbRectTerm = thumb.getBoundingClientRect();
  const txTerm = parseTranslateX(getComputedStyle(thumb).transform);

  // Switch back to Chat
  chatBtn.click();
  await waitThumbSettled(thumb, chatBtn.offsetLeft + 1);
  await nextFrames(2);
  const modeBackChat = pill.getAttribute("data-mode");
  const txBackChat = parseTranslateX(getComputedStyle(thumb).transform);

  // Test sibling .v3-seg-mini sliding thumb
  const miniThumb = document.querySelector('[data-testid="probe-seg-mini-thumb"]');
  const miniTx0 = parseTranslateX(getComputedStyle(miniThumb).transform);
  const recentBtn = document.querySelector('[data-testid="probe-seg-recent"]');
  recentBtn.click();
  await waitThumbSettled(miniThumb, recentBtn.offsetLeft);
  const miniTx2 = parseTranslateX(getComputedStyle(miniThumb).transform);

  // Test sibling .v3-mode-switch sliding thumb
  const fileThumb = document.querySelector('[data-testid="probe-file-thumb"]');
  const fileTx0 = parseTranslateX(getComputedStyle(fileThumb).transform);
  const editBtn = document.querySelector('[data-testid="probe-file-edit"]');
  editBtn.click();
  await waitThumbSettled(fileThumb, editBtn.offsetLeft);
  const fileTx2 = parseTranslateX(getComputedStyle(fileThumb).transform);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pillInBounds = pillRectBefore.left >= 0 && pillRectBefore.right <= vw && pillRectBefore.top >= 0 && pillRectBefore.bottom <= vh;

  return {
    colorAudit,
    animReady,
    transitionProp,
    thumbOpacity: Number(thumbCsChat.opacity),
    pillWidthDelta: Math.abs(pillRectAfterTerm.width - pillRectBefore.width),
    pillHeight: Math.round(pillRectBefore.height),
    pillInBounds,
    chatRect: { left: chatRect.left, width: chatRect.width, height: chatRect.height },
    termRect: { left: termRect.left, width: termRect.width, height: termRect.height },
    thumbRectChat: { left: thumbRectChat.left, width: thumbRectChat.width, height: thumbRectChat.height },
    thumbRectTerm: { left: thumbRectTerm.left, width: thumbRectTerm.width, height: thumbRectTerm.height },
    txChat,
    txTerm,
    txBackChat,
    modeAfterTerm,
    modeBackChat,
    hitChat,
    hitTerm,
    chatTruncated,
    termTruncated,
    miniTx0,
    miniTx2,
    fileTx0,
    fileTx2,
    nativeControls: document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length,
    hasEmoji: /\p{Extended_Pictographic}/u.test(hostEl.innerText || ""),
  };
};
window.run = window.runProbe;
`;

function assertNotPinkRgb(rgb: [number, number, number] | null, label: string) {
  if (!rgb) return;
  const [r, g, b] = rgb;
  const isWarmPinkHue = r > b + 15 && r > g + 15;
  const isMagentaPink = r > 180 && b > 100 && g < 150 && r - g > 35;
  assert.equal(
    isWarmPinkHue || isMagentaPink,
    false,
    `${label} must NEVER have pink RGB hue on Minimal White theme (got rgb(${r}, ${g}, ${b}))`,
  );
}

describe("b34 Real Headless Chromium: Neutral Fluid Sliding-Thumb Mode Switch & Zero Pink Leaks", () => {
  test("verifies neutral non-pink colors, GPU sliding thumb physics, zh/en & narrow icon-only geometry across Light & Dark", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: PROBE_ENTRY,
        entries: ["src/components/ChatTerminalModeSwitch.tsx", "src/components/FluidSegThumb.tsx"],
      },
      async (page) => {
        await page.setViewport(1440, 900);

        const scenarios = [
          { theme: "light", locale: "zh", paneWidth: 680 },
          { theme: "dark", locale: "zh", paneWidth: 680 },
          { theme: "light", locale: "en", paneWidth: 680 },
          { theme: "dark", locale: "en", paneWidth: 680 },
          { theme: "light", locale: "zh", paneWidth: 380 }, // <= 420px icon-only panehead breakpoint
          { theme: "dark", locale: "zh", paneWidth: 380 },
        ] as const;

        for (const sc of scenarios) {
          const ctx = `${sc.theme}/${sc.locale}/pane=${sc.paneWidth}px`;
          const res = await page.evalJson(`window.runProbe(${JSON.stringify(sc)})`);

          // 1. Zero forced pink on Minimal White Light & Dark
          for (const [k, rgb] of Object.entries(res.colorAudit)) {
            assertNotPinkRgb(rgb as [number, number, number] | null, `${ctx} ${k}`);
          }

          // 2. Fluid GPU sliding thumb exists, visible, animated, zero layout shift
          assert.equal(res.thumbOpacity, 1, `${ctx}: sliding thumb must be visible`);
          assert.equal(res.animReady, "1", `${ctx}: sliding thumb must enable spring transition after initial paint`);
          assert.match(res.transitionProp, /transform/, `${ctx}: sliding thumb must transition GPU transform`);
          assert.equal(res.pillHeight, 26, `${ctx}: outer pill height stays 26px (WCAG 2.2 contract)`);
          assert.ok(res.pillWidthDelta <= 0.5, `${ctx}: zero layout shift on mode toggle (delta=${res.pillWidthDelta})`);
          assert.equal(res.pillInBounds, true, `${ctx}: mode pill stays inside viewport bounds`);

          // 3. Thumb tracks actual button coordinates accurately on both Chat and Terminal
          assert.equal(res.modeAfterTerm, "term", `${ctx}: clicking terminal switches mode to term`);
          assert.equal(res.modeBackChat, "chat", `${ctx}: clicking chat switches mode back to chat`);
          assert.ok(res.txTerm > res.txChat + 16, `${ctx}: sliding thumb must glide right (${res.txChat} -> ${res.txTerm})`);
          assert.ok(Math.abs(res.txBackChat - res.txChat) <= 1.5, `${ctx}: sliding thumb returns to chat origin (${res.txBackChat} vs ${res.txChat})`);
          assert.ok(
            Math.abs(res.thumbRectChat.width - (res.chatRect.width - 2)) <= 2,
            `${ctx}: chat thumb width matches button (${res.thumbRectChat.width} vs ${res.chatRect.width - 2})`,
          );
          assert.ok(
            Math.abs(res.thumbRectTerm.width - (res.termRect.width - 2)) <= 2,
            `${ctx}: term thumb width matches button (${res.thumbRectTerm.width} vs ${res.termRect.width - 2})`,
          );

          // 4. Zero occlusion, zero text clipping, zero native controls, zero emoji
          assert.equal(res.hitChat, true, `${ctx}: chat button must pass elementFromPoint hit-test`);
          assert.equal(res.hitTerm, true, `${ctx}: term button must pass elementFromPoint hit-test`);
          assert.equal(res.chatTruncated, false, `${ctx}: chat label must not truncate`);
          assert.equal(res.termTruncated, false, `${ctx}: term label must not truncate`);
          assert.equal(res.nativeControls, 0, `${ctx}: zero native OS controls`);
          assert.equal(res.hasEmoji, false, `${ctx}: zero emoji`);

          // 5. Sibling .v3-seg-mini & .v3-mode-switch thumbs glide cleanly across 3 tabs
          assert.ok(res.miniTx2 > res.miniTx0 + 30, `${ctx}: sidebar .v3-seg-mini thumb must glide (${res.miniTx0} -> ${res.miniTx2})`);
          assert.ok(res.fileTx2 > res.fileTx0 + 30, `${ctx}: file .v3-mode-switch thumb must glide (${res.fileTx0} -> ${res.fileTx2})`);
          t.diagnostic(
            `${ctx}: pillBg=${JSON.stringify(res.colorAudit.pillBg)} thumbBg=${JSON.stringify(res.colorAudit.thumbBg)} activeColor=${JSON.stringify(res.colorAudit.activeBtnColor)} tx=${Math.round(res.txChat)}->${Math.round(res.txTerm)}->${Math.round(res.txBackChat)} thumbW=${Math.round(res.thumbRectChat.width)}/${Math.round(res.thumbRectTerm.width)} miniTx=${Math.round(res.miniTx0)}->${Math.round(res.miniTx2)} fileTx=${Math.round(res.fileTx0)}->${Math.round(res.fileTx2)}`,
          );
        }

        assert.deepEqual(page.pageErrors, []);
        assert.deepEqual(page.consoleErrors, []);
      },
    );
  });
});
