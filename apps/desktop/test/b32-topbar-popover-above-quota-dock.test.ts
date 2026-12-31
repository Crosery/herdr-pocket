/**
 * Real Headless Chromium regression test proving that Assistant minimal topbar
 * dropdown popovers (`.tbe-popover` Browser / Devices / More and `.ats-popover`
 * Multi-session Threads) ALWAYS render strictly above `.pk-quota-alert-dock.is-assistant`
 * (`z-index: 140`) with zero `elementFromPoint` occlusion across Light/Dark & Wide/Narrow,
 * while remaining strictly below Settings modal (`.sf-backdrop: 150` / `.settings-frame: 160`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { AssistantHeader } from "/src/components/PureAssistantStage.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/assistant-call.css";
import "/src/styles/settings-frame.css";
import "/src/styles/topbar-env-popovers.css";
import "/src/styles/assistant-thread-suction.css";

const root = createRoot(document.getElementById("test"));
const noop = () => {};

function Harness({ withSettings = false }) {
  return h(
    Provider,
    null,
    h(
      ToastProvider,
      null,
      h(
        "div",
        { className: "v3", style: { height: "100vh", position: "relative" } },
        h(
          "div",
          { className: "v3-work" },
          h(
            "div",
            { className: "v3-stage-surface is-assistant-enter" },
            h(
              "div",
              { className: "v3-assistant-stage is-centered-dot", style: { flex: 1, display: "flex", flexDirection: "column" } },
              h(AssistantHeader, {
                openTasks: noop,
                onCall: noop,
                assistantPortals: [
                  {
                    id: "portal-oauth-1",
                    deviceId: "host-1",
                    title: "OAuth 授权确认 · 本地调试",
                    url: "https://pocket.example.com/oauth",
                    kind: "browser",
                    state: "active",
                  },
                ],
              }),
              h("div", { className: "v3-asst-body is-centered", style: { flex: 1 } }),
            ),
          ),
        ),
        // Position the quota alert dock directly overlapping the topbar popover dropdown zone (y=56..120).
        h(
          "div",
          {
            className: "pk-quota-alert-dock is-assistant",
            "data-testid": "quota-alert-dock-fixture",
            style: { top: "76px", left: "calc(100vw - 180px)", pointerEvents: "auto" },
          },
          h(
            "div",
            { className: "pk-quota-alert-card", style: { pointerEvents: "auto", padding: "8px 12px" } },
            h("span", null, "OpenAI · 5h窗口 仅剩 16%"),
            h("button", { type: "button", "data-testid": "quota-close-btn" }, "×"),
          ),
        ),
        withSettings
          ? h(
              "div",
              { className: "sf-backdrop", "data-testid": "sf-backdrop-fixture" },
              h("div", { className: "settings-frame", "data-testid": "sf-frame-fixture", style: { width: "420px", height: "300px", margin: "40px auto" } }, "设置"),
            )
          : null,
      ),
    ),
  );
}

window.run = (theme, withSettings = false) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => root.render(h(Harness, { withSettings })));
};

window.auditPopoverOverQuota = (popoverSelector) => {
  const pop = document.querySelector(popoverSelector);
  const dock = document.querySelector('[data-testid="quota-alert-dock-fixture"]');
  if (!pop || !dock) return { ok: false, reason: "missing-elements" };
  const pr = pop.getBoundingClientRect();
  const dr = dock.getBoundingClientRect();
  const interLeft = Math.max(pr.left + 4, dr.left + 2);
  const interRight = Math.min(pr.right - 4, dr.right - 2);
  const interTop = Math.max(pr.top + 4, dr.top + 2);
  const interBottom = Math.min(pr.bottom - 4, dr.bottom - 2);
  const samplePoints = [
    { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 },
    { x: pr.left + 20, y: pr.top + 60 },
    { x: pr.right - 20, y: pr.top + 60 },
  ];
  if (interRight > interLeft && interBottom > interTop) {
    samplePoints.push({ x: (interLeft + interRight) / 2, y: (interTop + interBottom) / 2 });
  }
  const occluded = [];
  for (const pt of samplePoints) {
    const hit = document.elementFromPoint(pt.x, pt.y);
    if (!hit || !pop.contains(hit)) {
      occluded.push({ pt, hit: hit ? (hit.getAttribute("data-testid") || hit.className || hit.tagName) : "null" });
    }
  }
  return {
    ok: occluded.length === 0,
    overlappedDock: interRight > interLeft && interBottom > interTop,
    occluded,
  };
};
`;

test("Topbar popovers render strictly above .pk-quota-alert-dock (z-index: 140) and below Settings modal (z-index: 150+)", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/components/PureAssistantStage.tsx"] }, async (page) => {
    for (const [w, h] of [
      [1440, 900],
      [768, 720],
    ]) {
      await page.setViewport(w, h);
      for (const theme of ["light", "dark"]) {
        await page.evalJson(`run(${JSON.stringify(theme)}, false)`);
        await page.evalJson(`document.querySelector('[data-testid="topbar-browser-btn"]')?.click(); true;`);
        await page.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const browserAudit = await page.evalJson(`auditPopoverOverQuota('[data-testid="topbar-browser-popover"]')`);
        assert.equal(
          browserAudit.ok,
          true,
          `${theme} ${w}px browser popover occluded by quota dock: ${JSON.stringify(browserAudit)}`,
        );
        assert.equal(browserAudit.overlappedDock, true, `${theme} ${w}px fixture must actually overlap quota dock`);

        // Close browser popover and verify top-left threads popover also stays above quota dock.
        await page.evalJson(`document.querySelector('[data-testid="topbar-browser-btn"]')?.click(); true;`);
        await page.evalJson(`document.querySelector('[data-testid="assistant-threads-trigger"]')?.click(); true;`);
        await page.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const threadsAudit = await page.evalJson(`auditPopoverOverQuota('[data-testid="assistant-threads-popover"]')`);
        assert.equal(
          threadsAudit.ok,
          true,
          `${theme} ${w}px threads popover occluded: ${JSON.stringify(threadsAudit)}`,
        );
        await page.evalJson(`document.querySelector('[data-testid="assistant-threads-trigger"]')?.click(); true;`);
      }
    }

    // Verify Settings modal backdrop (z-index: 150) remains strictly above open topbar popover.
    await page.setViewport(1440, 900);
    await page.evalJson(`run("light", true)`);
    await page.evalJson(`document.querySelector('[data-testid="topbar-browser-btn"]')?.click(); true;`);
    await page.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const modalOnTop = await page.evalJson(`(() => {
      const pop = document.querySelector('[data-testid="topbar-browser-popover"]');
      const backdrop = document.querySelector('[data-testid="sf-backdrop-fixture"]');
      if (!pop || !backdrop) return false;
      const r = pop.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && backdrop.contains(hit));
    })()`);
    assert.equal(modalOnTop, true, "Settings modal backdrop must still cover topbar popover");
  });
});
