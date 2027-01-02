/**
 * Real Headless Chromium (Vite + CDP) verification suite for H5 / HarmonyOS
 * Apple iOS 26 HIG Liquid Glass mobile parity (`phoneGlass.css`, `MobileAppShell.tsx`,
 * `PhoneNavigationWeb.tsx`, `ExperimentalAssistantHubWeb.tsx`, `ExperimentalSessionsHubWeb.tsx`):
 * 1. Across `390×844` & `375×812` × Light & Dark × Paper & Blush-Pink themes:
 *    - Floating pill tab dock renders detached rounded capsule (`borderRadius >= 24px`,
 *      `backdropFilter` blur + saturate, inset specular rim, centered horizontally, width < viewport).
 *    - Active tab renders concentric rounded capsule indicator inside the dock.
 *    - Circular glass header controls & switcher pills render with glass blur, single-row `<= 64px`
 *      topbar height, zero clipping, zero `elementFromPoint` occlusion, zero horizontal overflow,
 *      zero native OS controls, zero emoji, and zero console/page errors across all 4 tabs.
 * 2. Real interactive state transitions: switch all 4 tabs, toggle Sessions Scope panel open/close,
 *    open/close Assistant Needs-You sheet.
 * 3. Accessibility & performance contracts: `@supports` fallback, `@media (prefers-reduced-transparency: reduce)`
 *    opaque fallback, and zero `backdrop-filter` applied to full-viewport modal scrims.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const LIQUID_GLASS_MOBILE_ENTRY = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/mobile-v3.css";
import "/src/mobile/phoneLayout.css";
import "/src/mobile/phoneGlass.css";

import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell } from "/src/mobile/MobileAppShell.tsx";
import { liveStore, settingsStore, applyThemeAttribute } from "/src/lib/store.ts";
import { assistantStore } from "/src/lib/assistant.ts";
import { setActiveTheme } from "/src/lib/themes.ts";

const hostEl = document.getElementById("test");
hostEl.style.height = "100vh";
hostEl.style.width = "100vw";
hostEl.style.margin = "0";
const root = createRoot(hostEl);

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function auditGlassControls(container) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const clipped = [];
  const occluded = [];
  let nativeControls = 0;
  for (const el of container.querySelectorAll("select, input[type='checkbox'], input[type='radio']")) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) nativeControls += 1;
  }
  const controls = [...container.querySelectorAll("button, [role='tab'], [role='switch'], [role='checkbox']")];
  for (const el of controls) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (r.bottom <= 0 || r.top >= vh) continue;
    const id = el.dataset.testid || el.getAttribute("aria-label") || el.textContent.trim().slice(0, 24);
    if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
      clipped.push({ id, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), vw, vh });
    }
    const cx = Math.max(0, Math.min(vw - 1, r.left + r.width / 2));
    const cy = Math.max(0, Math.min(vh - 1, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && !(hit === el || el.contains(hit) || hit.contains(el))) {
      occluded.push({ id, hitTag: hit.tagName, hitClass: hit.className });
    }
  }
  return {
    clipped,
    occluded,
    nativeControls,
    hasEmoji: EMOJI_RE.test(container.innerText || ""),
    overflowX: document.documentElement.scrollWidth > vw + 1,
  };
}

const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

window.runLiquidGlassMobile = async (theme, presetId) => {
  localStorage.clear();
  applyThemeAttribute(theme);
  setActiveTheme(presetId);
  settingsStore.set({
    server: "https://self.pocket.example.com",
    deviceId: "phone-ios26",
    theme,
    textScale: 1,
    mobileUiV3: true,
    defaultAgentMode: "chat",
  });
  const now = Date.now();
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-a": { id: "host-a", name: "Mac Studio", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: now },
      "host-b": { id: "host-b", name: "Linux Workstation", kind: "host", platform: "linux", online: true, createdAt: 1, lastSeenAt: now },
    },
    agents: {
      "host-a": [
        { key: "host-a/ag-1", id: "ag-1", localId: "ag-1", deviceId: "host-a", deviceName: "Mac Studio", source: "hc", harness: "claude", status: "blocked", title: "确认移动端构建参数", where: "pocket / 1", preview: "等待你确认继续", updatedAt: now - 1000, statusSince: now - 1000 },
        { key: "host-a/ag-2", id: "ag-2", localId: "ag-2", deviceId: "host-a", deviceName: "Mac Studio", source: "hc", harness: "codex", status: "working", title: "运行组件回归检查", where: "pocket / 2", preview: "正在执行测试", updatedAt: now - 2000, statusSince: now - 2000 },
      ],
      "host-b": [
        { key: "host-b/ag-3", id: "ag-3", localId: "ag-3", deviceId: "host-b", deviceName: "Linux Workstation", source: "hc", harness: "gemini", status: "done", title: "同步中继状态", where: "relay / 1", preview: "已完成", updatedAt: now - 3000, statusSince: now - 3000 },
      ],
    },
    spaces: {
      "host-a": [{ id: "sp-1", name: "pocket", dir: "/workspace/demo/pocket" }],
      "host-b": [{ id: "sp-2", name: "relay", dir: "/workspace/demo/relay" }],
    },
  });
  assistantStore.set({ loaded: true, unread: 1, items: [] });

  function Harness() {
    const [tab, setTab] = useState("agents");
    const [selectedAgentKey, setSelectedAgentKey] = useState(null);
    return h(MobileAppShell, {
      tab,
      onTab: setTab,
      selectedAgentKey,
      onSelectAgent: setSelectedAgentKey,
      workbenchAgent: null,
      onOpenWorkbench: () => {},
      onPairPhone: () => {},
      onConnectRelay: () => {},
      banner: null,
      overlays: null,
      fontSize: "14px",
    });
  }

  flushSync(() => {
    root.render(h(Provider, null, h(ToastProvider, null, h(Harness))));
  });
  await settle();

  const inspectDock = () => {
    const vw = window.innerWidth;
    const dock = document.querySelector('[data-testid="experimental-mobile-tabbar"]');
    const pill = dock?.querySelector('[data-glass-pill="1"]');
    const activeBtn = dock?.querySelector(".phone-slot.is-active");
    const pillRect = pill?.getBoundingClientRect();
    const pillStyle = pill ? getComputedStyle(pill) : null;
    const activeStyle = activeBtn ? getComputedStyle(activeBtn) : null;
    return {
      hasGlassDock: dock?.getAttribute("data-glass-dock") === "1",
      pillWidth: pillRect ? Math.round(pillRect.width) : 0,
      pillHeight: pillRect ? Math.round(pillRect.height) : 0,
      pillDetached: pillRect ? pillRect.width < vw - 16 : false,
      pillCenterDelta: pillRect ? Math.abs((pillRect.left + pillRect.width / 2) - vw / 2) : 999,
      pillRadiusPx: pillStyle ? Number.parseFloat(pillStyle.borderTopLeftRadius) : 0,
      pillBackdrop: pillStyle ? (pillStyle.backdropFilter || pillStyle.webkitBackdropFilter || "") : "",
      pillShadow: pillStyle?.boxShadow || "",
      activeRadiusPx: activeStyle ? Number.parseFloat(activeStyle.borderTopLeftRadius) : 0,
      activeBg: activeStyle?.backgroundColor || "",
    };
  };

  // Tab 1: Sessions + interactive Scope panel toggle
  const scopeTrigger = document.querySelector('[data-testid="mp-exp-scope-trigger"]');
  const searchBtn = document.querySelector('[data-testid="mp-exp-search-toggle"]');
  const scopeStyle = scopeTrigger ? getComputedStyle(scopeTrigger) : null;
  const searchStyle = searchBtn ? getComputedStyle(searchBtn) : null;
  const sessionsTopbarH = document.querySelector(".mp-exp-topbar")?.getBoundingClientRect().height ?? 0;

  scopeTrigger?.click();
  await settle();
  const scopeOpened = scopeTrigger?.getAttribute("aria-expanded") === "true";
  scopeTrigger?.click();
  await settle();
  const scopeClosed = scopeTrigger?.getAttribute("aria-expanded") === "false";

  const agentsResult = {
    dock: inspectDock(),
    sessionsTopbarH,
    scopeRadiusPx: scopeStyle ? Number.parseFloat(scopeStyle.borderTopLeftRadius) : 0,
    scopeBackdrop: scopeStyle ? (scopeStyle.backdropFilter || scopeStyle.webkitBackdropFilter || "") : "",
    searchRadiusPx: searchStyle ? Number.parseFloat(searchStyle.borderTopLeftRadius) : 0,
    searchBackdrop: searchStyle ? (searchStyle.backdropFilter || searchStyle.webkitBackdropFilter || "") : "",
    scopeOpened,
    scopeClosed,
    audit: auditGlassControls(document.querySelector(".mp-shell")),
  };

  // Tab 2: Assistant + interactive NeedsYou modal open/close
  document.querySelector('[data-testid="mp-exp-tab-assistant"]')?.click();
  await settle();
  const switcher = document.querySelector('[data-testid="exp-web-assistant-switcher"]');
  const bellBtn = document.querySelector('[data-testid="experimental-web-needs-bell"]');
  const switcherStyle = switcher ? getComputedStyle(switcher) : null;
  const bellStyle = bellBtn ? getComputedStyle(bellBtn) : null;
  const asstHeaderH = document.querySelector(".mp-exp-asst-header")?.getBoundingClientRect().height ?? 0;
  bellBtn?.click();
  await settle();
  const needsOpened = Boolean(document.querySelector('[role="dialog"]'));
  document.querySelector('[role="dialog"] button[aria-label="关闭"]')?.click();
  await settle();
  const needsClosed = !document.querySelector('[role="dialog"]');

  const assistantResult = {
    dock: inspectDock(),
    asstHeaderH,
    switcherRadiusPx: switcherStyle ? Number.parseFloat(switcherStyle.borderTopLeftRadius) : 0,
    switcherBackdrop: switcherStyle ? (switcherStyle.backdropFilter || switcherStyle.webkitBackdropFilter || "") : "",
    bellRadiusPx: bellStyle ? Number.parseFloat(bellStyle.borderTopLeftRadius) : 0,
    bellBackdrop: bellStyle ? (bellStyle.backdropFilter || bellStyle.webkitBackdropFilter || "") : "",
    needsOpened,
    needsClosed,
    audit: auditGlassControls(document.querySelector(".mp-shell")),
  };

  // Tab 3: Devices
  document.querySelector('[data-testid="mp-exp-tab-devices"]')?.click();
  await settle();
  const devicesResult = {
    dock: inspectDock(),
    audit: auditGlassControls(document.querySelector(".mp-shell")),
  };

  // Tab 4: Settings
  document.querySelector('[data-testid="mp-exp-tab-settings"]')?.click();
  await settle();
  const settingsResult = {
    dock: inspectDock(),
    audit: auditGlassControls(document.querySelector(".mp-shell")),
  };

  return { agents: agentsResult, assistant: assistantResult, devices: devicesResult, settings: settingsResult };
};
window.run = { runLiquidGlassMobile: window.runLiquidGlassMobile };
`;

test("phoneGlass.css enforces @supports + prefers-reduced-transparency fallbacks and forbids full-viewport scrim blur", () => {
  const css = readFileSync(path.join(DESKTOP_ROOT, "src/mobile/phoneGlass.css"), "utf8");
  assert.match(css, /backdrop-filter:\s*blur\(24px\)\s*saturate\(180%\)/);
  assert.match(css, /@supports\s+not\s+\(\(backdrop-filter:/);
  assert.match(css, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/);
  assert.match(css, /backdrop-filter:\s*none;/);
  assert.equal(/\.pk-dialog-overlay[\s\S]*?backdrop-filter:\s*blur/i.test(css), false, "never blur full-viewport modal scrims");
});

test("Real Headless Chromium H5/HarmonyOS Liquid Glass parity across 390x844 & 375x812 × Light/Dark × Blush-Pink/Paper", async (t) => {
  await runRendererProbe(
    t,
    { entry: LIQUID_GLASS_MOBILE_ENTRY, entries: ["src/mobile/MobileAppShell.tsx"] },
    async (page) => {
      for (const [w, h] of [[390, 844], [375, 812]] as const) {
        await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: true });
        for (const theme of ["light", "dark"] as const) {
          for (const presetId of ["blush-pink", "minimal-white"] as const) {
            const ctx = `${w}x${h} ${theme} ${presetId}`;
            const res = await page.evalJson(`window.runLiquidGlassMobile(${JSON.stringify(theme)}, ${JSON.stringify(presetId)})`);

            // Sessions tab glass chrome & floating pill dock
            assert.equal(res.agents.dock.hasGlassDock, true, `${ctx}: glass dock marker required`);
            assert.equal(res.agents.dock.pillDetached, true, `${ctx}: floating pill must be detached from viewport edges`);
            assert.ok(res.agents.dock.pillCenterDelta <= 4, `${ctx}: floating pill must stay centered (delta=${res.agents.dock.pillCenterDelta})`);
            assert.equal(res.agents.dock.pillHeight, 60, `${ctx}: floating pill height must be 60px`);
            assert.ok(res.agents.dock.pillRadiusPx >= 24, `${ctx}: pill borderRadius >= 24px`);
            assert.match(res.agents.dock.pillBackdrop, /blur\(/, `${ctx}: floating pill requires backdrop blur`);
            assert.match(res.agents.dock.pillShadow, /inset/, `${ctx}: floating pill requires top specular rim`);
            assert.ok(res.agents.dock.activeRadiusPx >= 24, `${ctx}: active tab requires concentric pill radius`);
            assert.notEqual(res.agents.dock.activeBg, "rgba(0, 0, 0, 0)", `${ctx}: active tab requires tinted concentric fill`);

            assert.ok(res.agents.sessionsTopbarH > 0 && res.agents.sessionsTopbarH <= 64, `${ctx}: single-row Sessions topbar <= 64px (${res.agents.sessionsTopbarH}px)`);
            assert.ok(res.agents.scopeRadiusPx >= 20, `${ctx}: scope pill radius >= 20px`);
            assert.match(res.agents.scopeBackdrop, /blur\(/, `${ctx}: scope pill requires glass blur`);
            assert.ok(res.agents.searchRadiusPx >= 18, `${ctx}: search button must be circular glass`);
            assert.match(res.agents.searchBackdrop, /blur\(/, `${ctx}: search button requires glass blur`);
            assert.equal(res.agents.scopeOpened, true, `${ctx}: clicking scope trigger opens panel`);
            assert.equal(res.agents.scopeClosed, true, `${ctx}: clicking scope trigger again closes panel reversibly`);

            // Assistant tab glass chrome & interactive modal
            assert.ok(res.assistant.asstHeaderH > 0 && res.assistant.asstHeaderH <= 64, `${ctx}: single-row Assistant header <= 64px (${res.assistant.asstHeaderH}px)`);
            assert.ok(res.assistant.switcherRadiusPx >= 20, `${ctx}: switcher pill must be rounded glass`);
            assert.match(res.assistant.switcherBackdrop, /blur\(/, `${ctx}: switcher pill requires glass blur`);
            assert.ok(res.assistant.bellRadiusPx >= 18, `${ctx}: bell button must be circular glass`);
            assert.match(res.assistant.bellBackdrop, /blur\(/, `${ctx}: bell button requires glass blur`);
            assert.equal(res.assistant.needsOpened, true, `${ctx}: clicking bell opens NeedsYou modal`);
            assert.equal(res.assistant.needsClosed, true, `${ctx}: closing NeedsYou modal restores cleanly`);

            // All 4 tabs: zero clipping, zero occlusion, zero overflow, zero native controls, zero emojis
            for (const tabName of ["agents", "assistant", "devices", "settings"] as const) {
              const a = res[tabName].audit;
              assert.deepEqual(a.clipped, [], `${ctx}/${tabName}: zero clipped controls`);
              assert.deepEqual(a.occluded, [], `${ctx}/${tabName}: zero occluded controls`);
              assert.equal(a.overflowX, false, `${ctx}/${tabName}: zero horizontal overflow`);
              assert.equal(a.nativeControls, 0, `${ctx}/${tabName}: zero native OS controls`);
              assert.equal(a.hasEmoji, false, `${ctx}/${tabName}: zero emojis`);
            }
          }
        }
      }
      assert.deepEqual(page.pageErrors, [], "zero uncaught page errors");
      assert.deepEqual(page.consoleErrors, [], "zero console errors");
    },
  );
});
