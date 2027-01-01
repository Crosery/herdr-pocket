import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const SHOTS_DIR = join(tmpdir(), "b33-onboarding-ux-shots");

function buildProbeEntry(): string {
  return `
import React, { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/tutorial.css";
import "/src/styles/guided-tour.css";
import "/src/styles/onboarding-unified.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { UnifiedOnboardingFlow } from "/src/components/UnifiedOnboardingFlow.tsx";
import { SetupChecklistPill } from "/src/components/SetupChecklistPill.tsx";
import { EmptyStateCard } from "/src/components/EmptyStateCard.tsx";
import { ChatTerminalModeSwitch } from "/src/components/ChatTerminalModeSwitch.tsx";
import { SettingsView } from "/src/views/SettingsView.tsx";
import { startGuidedTour, destroyGuidedTour } from "/src/lib/guidedTour.ts";
import { resetOnboardingState } from "/src/lib/onboardingState.ts";
import { settingsStore } from "/src/lib/store.ts";

const rootEl = document.getElementById("root") || (() => {
  const d = document.createElement("div");
  d.id = "root";
  document.body.appendChild(d);
  return d;
})();
const root = createRoot(rootEl);
let seq = 0;

function inspect(selector) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  return {
    found: true,
    inViewport: r.left >= -0.5 && r.top >= -0.5 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5,
    hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
    zIndex: getComputedStyle(el).zIndex,
    rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) },
  };
}

function ModeDemo() {
  const [mode, setMode] = useState("chat");
  return h(ChatTerminalModeSwitch, { mode, onChange: setMode });
}

function OnboardingSuite() {
  return h("div", {
    style: {
      position: "fixed",
      inset: 0,
      overflowY: "auto",
      padding: "24px",
      background: "var(--page)",
      color: "var(--ink)",
      display: "flex",
      flexDirection: "column",
      gap: "20px",
      boxSizing: "border-box",
    },
  },
    h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" } },
      h("div", { "data-tour": "sidebar-agents-block", style: { fontWeight: 800, fontSize: "18px" } }, "Atmamis 新手体验工作台"),
      h("div", { style: { display: "inline-flex", alignItems: "center", gap: "12px" } },
        h(ModeDemo, null),
        h("button", {
          type: "button",
          className: "uof-step-btn",
          "data-tour": "sidebar-agents-grouping",
          "data-testid": "launch-tour-btn",
          onClick: () => startGuidedTour({ surface: "workbench", isReplay: true }),
        }, "开始互动引导"),
      ),
    ),
    h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "20px", alignItems: "start" } },
      h("div", { style: { maxWidth: "560px" } },
        h(UnifiedOnboardingFlow, {
          localComputerName: "Studio Mac",
          localOnline: true,
          recentWorkspaces: [
            { id: "ws-1", label: "demo-web", path: "/workspace/demo-web" },
            { id: "ws-2", label: "demo-api", path: "/workspace/demo-api" },
          ],
        }),
      ),
      h("div", { style: { display: "flex", flexDirection: "column", gap: "16px", alignItems: "stretch" } },
        h(EmptyStateCard, {
          title: "还没有打开的对话",
          description: "选一个最近项目，或直接发起空白对话。",
          primaryLabel: "新建空白对话",
          onPrimaryAction: () => {},
          secondaryChips: [
            { id: "import", label: "导入工作区", onClick: () => {} },
            { id: "connect", label: "连接电脑", onClick: () => {} },
          ],
        }),
        h("div", { style: { display: "flex", justifyContent: "flex-end" }, "data-tour": "sidebar-settings" },
          h(SetupChecklistPill, { defaultOpen: true, onReplayGuide: () => startGuidedTour({ surface: "workbench", isReplay: true }) }),
        ),
      ),
    ),
    h("div", {
      className: "pk-select-content",
      "data-testid": "high-z-popover-probe",
      style: {
        position: "fixed",
        left: "16px",
        bottom: "16px",
        padding: "8px 12px",
        fontSize: "12px",
      },
    }, "Popover (var(--z-popover))"),
  );
}

function SidebarSuite() {
  const agents = [
    { key: "t1", title: "OAuth 回调校验", sub: "demo-app", dormant: false },
    { key: "t2", title: "前端表格虚拟化", sub: "demo-app", dormant: false },
    { key: "t3", title: "终端渲染防抖", sub: "demo-app", dormant: false },
    { key: "t4", title: "CI 缓存策略优化", sub: "demo-infra", dormant: false },
    { key: "t5", title: "模型角色与思考适配", sub: "backend / models", dormant: true },
    { key: "t6", title: "动态思考等级与变体", sub: "backend / models", dormant: false },
  ];
  return h("div", { className: "v3", style: { position: "fixed", inset: 0, display: "flex", width: "100vw", height: "100vh", background: "var(--page)" } },
    h("aside", {
      className: "v3-sidebar",
      style: { width: "260px", height: "100vh", display: "flex", flexDirection: "column", background: "var(--surface)", borderRight: "1px solid var(--divider)" },
    },
      h("div", { className: "v3-lists" },
        h("section", { className: "v3-block v3-block-spaces" },
          h("div", { className: "v3-block-head" }, h("span", null, "空间"), h("span", { className: "v3-count v3-sec-count" }, "3")),
          h("div", { className: "v3-block-body" },
            h("div", { className: "v3-row" }, h("span", { className: "v3-row-label truncate" }, "demo-app")),
            h("div", { className: "v3-row" }, h("span", { className: "v3-row-label truncate" }, "demo-infra")),
            h("div", { className: "v3-row" }, h("span", { className: "v3-row-label truncate" }, "backend")),
          ),
        ),
        h("section", { className: "v3-block v3-block-agents", style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } },
          h("div", { className: "v3-block-head" }, h("span", null, "Agent"), h("span", { className: "v3-count v3-sec-count" }, String(agents.length))),
          h("div", { className: "v3-block-body", "data-testid": "sidebar-agents-body" },
            agents.map((a) =>
              h("div", {
                key: a.key,
                role: "button",
                tabIndex: 0,
                "data-agent-key": a.key,
                "data-dormant": a.dormant ? "true" : "false",
                className: "v3-row v3-agent has-sub" + (a.dormant ? " is-dormant" : ""),
              },
                h("div", { className: "v3-agent-body" },
                  h("div", { className: "v3-agent-top" },
                    h("span", { className: "v3-agent-title v3-row-label truncate" }, a.title),
                    h("span", { className: "v3-time" }, a.dormant ? "休眠" : "刚刚"),
                  ),
                  h("div", { className: "v3-agent-sub" },
                    h("span", { className: "v3-agent-sub-main" },
                      h("span", { className: "v3-agent-space-group" },
                        h("span", { className: "v3-agent-space-name truncate" }, a.sub),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h("main", { style: { flex: 1, padding: "24px", color: "var(--muted)" } }, "Sidebar Zero-Clip Verification Stage"),
  );
}

function SettingsSuite() {
  const [sec, setSec] = useState("general");
  return h("div", { style: { position: "fixed", inset: 0, width: "100vw", height: "100vh", background: "var(--page)", overflow: "hidden" } },
    h(SettingsView, {
      section: sec,
      onSection: setSec,
      mobileLayout: false,
      onPairPhone: () => {},
      onConnectRelay: () => {},
      onReopenGuide: () => {},
    }),
  );
}

window.run = {
  setTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    settingsStore.set({ theme });
  },
  mount(view) {
    destroyGuidedTour();
    resetOnboardingState();
    const child = view === "sidebar" ? h(SidebarSuite) : view === "settings" ? h(SettingsSuite) : h(OnboardingSuite);
    root.render(h(ToastProvider, { key: ++seq }, child));
  },
  startTour() {
    startGuidedTour({ surface: "workbench", isReplay: true });
  },
  destroyTour() {
    destroyGuidedTour();
  },
  inspect,
  click(sel) {
    const el = document.querySelector(sel);
    if (!el) throw new Error("missing: " + sel);
    el.click();
  },
  sidebarClipCheck() {
    const body = document.querySelector('[data-testid="sidebar-agents-body"]');
    if (!body) throw new Error("missing sidebar body");
    const br = body.getBoundingClientRect();
    const rows = [...body.querySelectorAll('.v3-row.v3-agent')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        key: el.getAttribute("data-agent-key"),
        dormant: el.getAttribute("data-dormant"),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        clippedBottomPx: Math.max(0, Math.round(r.bottom - br.bottom)),
      };
    });
    return { bodyBottom: Math.round(br.bottom), scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, rows };
  },
  overflowPx() {
    return Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth));
  },
};
`;
}

async function saveShot(page: { send: (m: string, p?: Record<string, unknown>) => Promise<{ data?: string }> }, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  if (shot?.data) {
    writeFileSync(join(SHOTS_DIR, name), Buffer.from(shot.data, "base64"));
  }
}

describe("b33 Onboarding UX, driver.js tour, z-index scale, Settings progressive disclosure & Sidebar zero-clip (real Chromium)", () => {
  test("verifies Light/Dark x Wide/Narrow layout, live tour stacking, mode switch, Settings drawer & Sidebar dormant row zero-clip", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: buildProbeEntry(),
        entries: [
          "src/components/UnifiedOnboardingFlow.tsx",
          "src/components/SetupChecklistPill.tsx",
          "src/components/EmptyStateCard.tsx",
          "src/components/ChatTerminalModeSwitch.tsx",
          "src/views/SettingsView.tsx",
          "src/lib/guidedTour.ts",
        ],
      },
      async (page) => {
        // 1. Wide (1440x900) Light & Dark — Unified 3-step onboarding + checklist + empty state + mode switch
        for (const theme of ["light", "dark"] as const) {
          await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
          await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
          await page.evalJson(`window.run.mount("onboarding")`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="unified-onboarding-flow"]'))`);

          const modeChat = await page.evalJson(`window.run.inspect('[data-testid="chat-term-mode-switch-chat"]')`);
          assert.equal(modeChat.inViewport, true, `modeChat not in viewport: ${JSON.stringify(modeChat)}`);
          assert.equal(modeChat.hitSelf, true, `modeChat occluded: ${JSON.stringify(modeChat)}`);

          await page.evalJson(`window.run.click('[data-testid="chat-term-mode-switch-term"]')`);
          const modeAfter = await page.evalJson(`document.querySelector('[data-testid="chat-term-mode-switch"]').getAttribute("data-mode")`);
          assert.equal(modeAfter, "term");

          assert.equal(await page.evalJson(`window.run.overflowPx()`), 0);
          await saveShot(page, `onboarding-wide-${theme}.png`);

          // Start driver.js spotlight tour and verify z-index strictly > popover (2200)
          await page.evalJson(`window.run.startTour()`);
          await page.waitFor(`Boolean(document.querySelector('.driver-popover.pk-guided-tour-popover'))`);
          await page.waitFor(`Number(getComputedStyle(document.querySelector('.driver-popover.pk-guided-tour-popover')).opacity) >= 0.99`);
          const tourZ = await page.evalJson(`Number(getComputedStyle(document.querySelector('.driver-popover.pk-guided-tour-popover')).zIndex)`);
          const popZ = await page.evalJson(`Number(getComputedStyle(document.querySelector('[data-testid="high-z-popover-probe"]')).zIndex)`);
          assert.ok(tourZ > popZ, `Tour z-index (${tourZ}) must exceed popover (${popZ})`);
          const nextBtn = await page.evalJson(`window.run.inspect('.driver-popover-next-btn')`);
          assert.equal(nextBtn.inViewport, true);
          assert.equal(nextBtn.hitSelf, true);
          await saveShot(page, `tour-wide-${theme}.png`);
          await page.evalJson(`window.run.destroyTour()`);
        }

        // 2. Narrow (640x760) Light — zero horizontal overflow
        await page.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 760, deviceScaleFactor: 1, mobile: false });
        await page.evalJson(`window.run.setTheme("light")`);
        await page.evalJson(`window.run.mount("onboarding")`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="unified-onboarding-flow"]'))`);
        assert.equal(await page.evalJson(`window.run.overflowPx()`), 0);
        await saveShot(page, `onboarding-narrow-light.png`);

        // 3. Settings Progressive Disclosure (5 Basic -> toggle Advanced -> 12 total -> toggle back)
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
          await page.evalJson(`window.run.mount("settings")`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="settings-basic-group"]'))`);
          const basicCount = await page.evalJson(`document.querySelectorAll('[data-testid="settings-basic-group"] > button').length`);
          assert.equal(basicCount, 5);
          assert.equal(await page.evalJson(`Boolean(document.querySelector('[data-testid="settings-advanced-drawer"]'))`), false);
          if (theme === "light") await saveShot(page, `settings-basic-light.png`);

          await page.evalJson(`window.run.click('[data-testid="settings-advanced-toggle"]')`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="settings-advanced-drawer"]'))`);
          await saveShot(page, `settings-advanced-${theme}.png`);

          await page.evalJson(`window.run.click('[data-testid="settings-advanced-toggle"]')`);
          await page.waitFor(`!document.querySelector('[data-testid="settings-advanced-drawer"]')`);
        }

        // 4. Sidebar S6 Zero-Clip Check (1440x900 Light & Dark)
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
          await page.evalJson(`window.run.mount("sidebar")`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="sidebar-agents-body"]'))`);
          const clip = await page.evalJson<{ rows: Array<{ key: string; dormant: string; clippedBottomPx: number }> }>(`window.run.sidebarClipCheck()`);
          for (const row of clip.rows) {
            assert.equal(row.clippedBottomPx, 0, `Row ${row.key} (dormant=${row.dormant}) clipped by ${row.clippedBottomPx}px in ${theme}`);
          }
          await saveShot(page, `sidebar-zeroclip-${theme}.png`);
        }
      },
    );
  });
});
