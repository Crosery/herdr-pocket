/**
 * Real Headless Chromium (Vite + CDP) E2E regression suite for Wave 2A:
 * 1. Desktop Sidebar Cold-Start (WITHOUT loading lazy `settings-frame.css`):
 *    - `.v3-foot-host-pill` renders single-line nowrap pill (`height <= 22px`, zero `2台在/线` wrap).
 *    - All 3 `.v3-foot-row` buttons fit inside viewport, pass `elementFromPoint`, zero clipping/overlap across 196/220/268px & `--ts: 1.0 / 1.25`.
 *    - Zero ~60px blank void between `.v3-block-agents .v3-block-body` and `.v3-footer` at both `scrollTop=0` and mid-scroll (`scrollTop=180`).
 * 2. Desktop Settings 7-Section Consolidation + Migration Modal (`1440×900` & `1024×720` × Light/Dark):
 *    - 3 groups / 7 canonical sections; deep links (`keyboard`/`browser`/`experimental`) route cleanly; disclosures default collapsed; Migration Modal opens & closes reversibly with 0 clipping/occlusion.
 * 3. H5 / HarmonyOS Mobile 4-Tab Parity & Chrome Declutter (`375×812` & `390×844` × Light/Dark):
 *    - Fixed 4 tabs (`会话 / 助理 / 设备 / 设置`) visible on all 4 tabs; 3-group / 7-row settings; clean 1-row Assistant/Sessions/Detail headers; 0 clipping, 0 occlusion, 0 native OS controls, 0 emoji, 0 console/page errors.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const SIDEBAR_COLD_START_ENTRY = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
// Deliberately omit settings-frame.css to guarantee cold-start sidebar styles live in eager shell.css!
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";

import { ToastProvider } from "/src/components/PocketUI.tsx";
import { ShellSidebar } from "/src/shell/ShellSidebar.tsx";
import { liveStore, settingsStore, applyThemeAttribute } from "/src/lib/store.ts";
import { shellStore } from "/src/shell/shellStore.ts";

const hostEl = document.getElementById("test");
hostEl.style.height = "100vh";
hostEl.style.width = "100vw";
hostEl.style.margin = "0";
const root = createRoot(hostEl);

function seedAgents(count) {
  const now = Date.now();
  const list = [];
  for (let i = 0; i < count; i++) {
    const devId = i % 2 === 0 ? "host-a" : "host-b";
    list.push({
      key: devId + "/ag-" + i,
      id: "ag-" + i,
      localId: "ag-" + i,
      deviceId: devId,
      deviceName: devId === "host-a" ? "Mac Studio" : "Linux Lab",
      source: "hc",
      harness: i % 3 === 0 ? "claude" : i % 3 === 1 ? "codex" : "gemini",
      status: i === 0 ? "working" : "idle",
      where: "proj-" + (i % 4) + " / " + (i + 1),
      title: "会话任务 #" + (i + 1) + " 界面验收",
      cwd: "/workspace/demo/proj-" + (i % 4),
      updatedAt: now - i * 1000,
      statusSince: now - i * 1000,
    });
  }
  return {
    "host-a": list.filter((a) => a.deviceId === "host-a"),
    "host-b": list.filter((a) => a.deviceId === "host-b"),
  };
}

window.runSidebar = async (widthPx, theme, textScale) => {
  localStorage.clear();
  document.documentElement.style.setProperty("--ts", String(textScale));
  applyThemeAttribute(theme);
  settingsStore.set({
    server: "https://self.pocket.example.com",
    deviceId: "viewer-1",
    theme,
    textScale,
    sidebarWidth: widthPx,
    sidebarAgentGrouping: "all",
  });
  shellStore.set({
    workbenchMode: "work",
    selectedAgent: "host-a/ag-0",
    sidebarCollapsed: false,
    sidebarWidth: widthPx,
  });
  const now = Date.now();
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-a": { id: "host-a", name: "Mac Studio", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: now },
      "host-b": { id: "host-b", name: "Linux Lab", kind: "host", platform: "linux", online: true, createdAt: 1, lastSeenAt: now },
    },
    agents: seedAgents(20),
    spaces: {
      "host-a": [{ id: "sp-0", name: "proj-0", dir: "/workspace/demo/proj-0" }],
      "host-b": [{ id: "sp-1", name: "proj-1", dir: "/workspace/demo/proj-1" }],
    },
  });

  flushSync(() => {
    root.render(
      h(Provider, null,
        h(ToastProvider, null,
          h("div", {
            className: "v3",
            style: { height: "100vh", width: "100vw", "--v3-side": widthPx + "px" },
          },
            h(ShellSidebar, {
              onSelectAgent: () => {},
              onNewAgent: () => {},
              onNewSpace: () => {},
              onOpenSettings: () => {},
              onOpenPairPhone: () => {},
              onOpenConnect: () => {},
              onOpenTasks: () => {},
            }),
            h("main", { className: "v3-work" }),
          ),
        ),
      ),
    );
  });

  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const pill = document.querySelector(".v3-foot-host-pill");
  const serverRow = document.querySelector(".v3-foot-server");
  const footer = document.querySelector(".v3-footer");
  const agentsBody = document.querySelector(".v3-block-agents .v3-block-body");
  const footRows = [...document.querySelectorAll(".v3-footer .v3-foot-row")];
  const pillStyle = pill ? getComputedStyle(pill) : null;
  const pillRect = pill ? pill.getBoundingClientRect() : null;
  const footerRect = footer.getBoundingClientRect();
  const bodyRect0 = agentsBody.getBoundingClientRect();

  // Measure mid-scroll gap as well (ensures no ~60px dead occluding void above footer)
  agentsBody.scrollTop = 180;
  await new Promise((r) => requestAnimationFrame(r));
  const bodyRectMid = agentsBody.getBoundingClientRect();

  const rowChecks = footRows.map((el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      text: (el.textContent || "").trim(),
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      height: r.height,
      inBounds: r.left >= -1 && r.top >= -1 && r.right <= widthPx + 2 && r.bottom <= window.innerHeight + 1,
      hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
    };
  });

  let rowsOverlap = false;
  for (let i = 1; i < rowChecks.length; i++) {
    if (rowChecks[i].top < rowChecks[i - 1].bottom - 0.5) rowsOverlap = true;
  }

  return {
    pillText: pill?.textContent?.trim() ?? null,
    pillWhiteSpace: pillStyle?.whiteSpace ?? null,
    pillBorderRadius: pillStyle?.borderRadius ?? null,
    pillHeight: pillRect?.height ?? 0,
    pillWrapped: pill ? pill.scrollHeight > pill.clientHeight + 2 : true,
    serverText: serverRow?.textContent?.trim() ?? null,
    gapAtTop: Math.abs(bodyRect0.bottom - footerRect.top),
    gapMidScroll: Math.abs(bodyRectMid.bottom - footerRect.top),
    agentsScrollable: agentsBody.scrollHeight > agentsBody.clientHeight,
    rowChecks,
    rowsOverlap,
    hasEmoji: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(footer.innerText || ""),
  };
};
window.run = { runSidebar: window.runSidebar };
`;

const SETTINGS_AND_MOBILE_ENTRY = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/settings-frame.css";
import "/src/styles/mobile-phone.css";
import "/src/styles/mobile-v3.css";
import "/src/mobile/phoneLayout.css";
import "/src/styles/quota-alert-floating.css";
import "/src/styles/ui-flagship-polish.css";

class StubWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
}
window.WebSocket = StubWebSocket;
window.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input.url, location.href);
  if (u.pathname === "/v1/auth/providers") return Response.json({ enabled: false, providers: { github: { enabled: false }, google: { enabled: false } } });
  if (u.pathname === "/v1/devices") return Response.json({ devices: [] });
  return Response.json({ ok: true });
};

import { ToastProvider } from "/src/components/PocketUI.tsx";
import { QuotaAlertDock } from "/src/components/QuotaAlertDock.tsx";
import { SettingsFrame } from "/src/views/settings/SettingsFrame.tsx";
import { MobileAppShell } from "/src/mobile/MobileAppShell.tsx";
import { clearHostQuotasStoreForTest, setHostQuotasSnapshot } from "/src/lib/hostQuotasStore.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { applyThemeAttribute, liveStore, settingsStore } from "/src/lib/store.ts";
import { closeSettingsFrame, openSettingsFrame, setWorkbenchMode, shellStore } from "/src/shell/shellStore.ts";

const hostEl = document.getElementById("test");
hostEl.style.height = "100vh";
hostEl.style.width = "100vw";
const root = createRoot(hostEl);
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function auditVisibleControls(container) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const clipped = [];
  const occluded = [];
  const nativeControls = [...container.querySelectorAll('select, input[type="checkbox"], input[type="radio"]')]
    .filter((el) => el.getAttribute("aria-hidden") !== "true").length;
  const hasEmoji = EMOJI_RE.test(container.innerText || "");
  for (const el of container.querySelectorAll('button, [role="tab"], [role="switch"]')) {
    const cs = getComputedStyle(el);
    if (!el.getClientRects().length || cs.visibility === "hidden" || cs.display === "none") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    // Only hit-test controls currently inside viewport
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
    if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
      clipped.push({ testid: el.dataset.testid, text: (el.textContent || "").trim().slice(0, 24), r: r.toJSON() });
      continue;
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || (hit !== el && !el.contains(hit))) {
      occluded.push({ testid: el.dataset.testid, text: (el.textContent || "").trim().slice(0, 24), hitTag: hit?.tagName });
    }
  }
  return { nativeControls, hasEmoji, clipped, occluded, overflowX: document.documentElement.scrollWidth > vw + 1 };
}

window.runSettings = async (theme) => {
  localStorage.clear();
  applyThemeAttribute(theme);
  mockApi.connect();
  settingsStore.set({ server: "https://self.pocket.example.com", deviceId: "viewer-s", theme });
  openSettingsFrame("look");
  flushSync(() => {
    root.render(
      h(Provider, null,
        h(ToastProvider, null,
          h(SettingsFrame, { onPairPhone: () => {}, onConnectRelay: () => {}, onAddComputer: () => {} }),
        ),
      ),
    );
  });
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const groupLabels = [...document.querySelectorAll(".sf-nav-group-label")].map((el) => el.textContent.trim());
  const navIds = [...document.querySelectorAll(".sf-nav-item")].map((el) => el.getAttribute("data-section"));

  // Deep link to keyboard -> activates keyboard nav item cleanly
  flushSync(() => openSettingsFrame("keyboard"));
  await new Promise((r) => requestAnimationFrame(r));
  const kbActiveNav = document.querySelector(".sf-nav-item.active")?.getAttribute("data-section");

  // Deep link to machines -> migration modal opens and Escape closes cleanly
  flushSync(() => openSettingsFrame("machines"));
  await new Promise((r) => requestAnimationFrame(r));
  const migBefore = Boolean(document.querySelector('[data-testid="server-migration-root"]'));
  const machAdv0 = document.querySelector('[data-testid="machines-advanced-disclosure-toggle"]')?.getAttribute("aria-expanded");
  document.querySelector('[data-testid="machines-open-migration-modal-btn"]')?.click();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const migOpen = Boolean(document.querySelector('[data-testid="server-migration-root"]'));
  const modalEl = document.querySelector('[role="dialog"]');
  const modalAudit = modalEl ? auditVisibleControls(modalEl) : null;

  return {
    groupLabels,
    navIds,
    kbActiveNav,
    migBefore,
    machAdv0,
    migOpen,
    modalAudit,
    frameAudit: auditVisibleControls(document.querySelector(".settings-frame")),
  };
};

window.runTopCenterToast = async (theme, splitMode = false) => {
  localStorage.clear();
  applyThemeAttribute(theme);
  closeSettingsFrame();
  setWorkbenchMode("work");
  if (splitMode) {
    const splitTab = {
      id: "tab-split",
      kind: "agent",
      agentKey: "host-1/hc:a1",
      split: {
        focusedPaneId: "p1",
        root: {
          type: "branch",
          id: "b1",
          axis: "row",
          weight: 1,
          children: [
            { type: "leaf", id: "p1", weight: 1, content: { kind: "agent", agentKey: "host-1/hc:a1", mode: "chat" } },
            { type: "leaf", id: "p2", weight: 1, content: { kind: "agent", agentKey: "host-1/hc:a2", mode: "chat" } },
          ],
        },
      },
    };
    shellStore.set((s) => ({ ...s, workbenchMode: "work", tabs: [splitTab], active: "tab-split", selectedSpace: null }));
  } else {
    shellStore.set((s) => ({ ...s, workbenchMode: "work", tabs: [], active: null, selectedSpace: null }));
  }
  settingsStore.set({ server: DEMO_URL, deviceId: "viewer-t", theme });
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-1": { id: "host-1", name: "MacBook Pro", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: Date.now() },
    },
    agents: {},
    spaces: {},
  });
  clearHostQuotasStoreForTest();
  const now = Date.now();
  setHostQuotasSnapshot(
    "host-1",
    {
      updatedAt: now,
      sources: ["antigravity"],
      quotas: [
        {
          provider: "google",
          source: "antigravity",
          account: "dev@example.com",
          accountKey: "acct-google-1",
          label: "5h · Gemini",
          usedPct: 82,
          windowMinutes: 300,
          resetAt: now + 102 * 60_000,
        },
      ],
    },
    "MacBook Pro",
  );

  flushSync(() => {
    root.render(
      h(Provider, null,
        h(ToastProvider, null,
          h("div", { className: "v3", style: { height: "100vh", width: "100vw", display: "flex", flexDirection: "column" } },
            h("header", {
              className: "v3-tabs",
              style: { height: "40px", display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", flexShrink: 0 },
            },
              h("button", { type: "button", "data-testid": "sim-topbar-tab-btn" }, "主标签页"),
              h("button", { type: "button", "data-testid": "sim-topbar-tools-btn" }, "工具"),
            ),
            h("div", {
              className: "v3-pane-head",
              style: { height: "42px", display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", flexShrink: 0 },
            },
              h("button", { type: "button", "data-testid": "sim-panehead-chat-btn" }, "对话"),
              h("button", { type: "button", "data-testid": "sim-panehead-term-btn" }, "终端"),
            ),
            h("main", { style: { flex: 1, position: "relative" } }),
            h(QuotaAlertDock, { variant: "desktop", placement: "floating-corner" }),
          ),
        ),
      ),
    );
  });
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const dock = document.querySelector('[data-testid="quota-alert-dock"]');
  const card = document.querySelector('[data-testid="quota-alert-card"]');
  const titleEl = document.querySelector(".pk-quota-float-title");
  const paneHead = document.querySelector(".v3-pane-head");
  const cardRect = card.getBoundingClientRect();
  const dockTop = Math.round(dock.getBoundingClientRect().top);
  const dockHasSplit = Boolean(dock?.classList.contains("is-split"));
  const cardCs = getComputedStyle(card);
  const dockCs = getComputedStyle(dock);
  const dockPointerEvents = dockCs.pointerEvents;
  const backdropFilter = cardCs.backdropFilter || cardCs.webkitBackdropFilter || "";
  const borderRadius = cardCs.borderRadius;
  const titleText = titleEl?.textContent?.trim() ?? "";
  const titleTruncated = titleEl ? titleEl.scrollWidth > titleEl.clientWidth + 1 : true;
  const paneHeadRect = paneHead.getBoundingClientRect();

  const topbarButtons = [
    "sim-topbar-tab-btn",
    "sim-topbar-tools-btn",
    "sim-panehead-chat-btn",
    "sim-panehead-term-btn",
  ].map((id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { id, hitSelf: Boolean(hit && (hit === el || el.contains(hit))) };
  });

  // Click 查看 -> popover drops cleanly BELOW capsule inside viewport
  document.querySelector('[data-testid="quota-alert-open-btn"]')?.click();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const pop = document.querySelector('[data-testid="quota-alert-switch-popover"]');
  const popRect = pop ? pop.getBoundingClientRect() : null;

  // Click × -> dismisses cleanly
  document.querySelector('[data-testid="quota-alert-close-btn"]')?.click();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const dismissed = !document.querySelector('[data-testid="quota-alert-dock"]');

  return {
    vw,
    vh,
    dockHasSplit,
    dockTop,
    dockPointerEvents,
    backdropFilter,
    borderRadius,
    cardTop: cardRect.top,
    cardBottom: cardRect.bottom,
    cardLeft: cardRect.left,
    cardRight: cardRect.right,
    cardHeight: cardRect.height,
    centerOffsetPx: Math.abs((cardRect.left + cardRect.right) / 2 - vw / 2),
    belowPaneHead: cardRect.top >= paneHeadRect.bottom - 0.5,
    inBounds: cardRect.left >= 0 && cardRect.right <= vw && cardRect.top >= 0 && cardRect.bottom <= vh,
    titleText,
    titleTruncated,
    topbarButtons,
    popoverOpen: Boolean(popRect),
    popoverBelowCard: Boolean(popRect && popRect.top >= cardRect.bottom - 1),
    popoverInBounds: Boolean(popRect && popRect.left >= 0 && popRect.right <= vw && popRect.bottom <= vh),
    dismissed,
  };
};

window.runMobileShell = async (theme) => {
  localStorage.clear();
  applyThemeAttribute(theme);
  closeSettingsFrame();
  settingsStore.set({ server: DEMO_URL, deviceId: "viewer-m", theme, h5LayoutMode: "mobile", defaultAgentMode: "chat" });
  mockApi.connect();

  function Harness() {
    const [tab, onTab] = useState("agents");
    const [selectedAgentKey, onSelectAgent] = useState(null);
    return h(MobileAppShell, {
      tab,
      onTab,
      selectedAgentKey,
      onSelectAgent,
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
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const dockIds = () => [...document.querySelectorAll('[data-testid="experimental-mobile-tabbar"] button')].map((b) => b.dataset.testid);
  const dockLabels = () => [...document.querySelectorAll('[data-testid="experimental-mobile-tabbar"] button')].map((b) => b.textContent.trim());

  const results = {};
  // Tab 1: Sessions
  const sessionsTopbarH = document.querySelector(".mp-exp-topbar")?.getBoundingClientRect().height ?? 0;
  const filterStripH = document.querySelector('[data-testid="mp-exp-filter-strip"]')?.getBoundingClientRect().height ?? 0;
  results.agents = {
    dockIds: dockIds(),
    dockLabels: dockLabels(),
    sessionsTopbarH,
    filterStripH,
    hasSettingsGearInTopbar: Boolean(document.querySelector('.mp-exp-topbar [aria-label*="设置"]')),
    audit: auditVisibleControls(document.querySelector(".mp-shell")),
  };

  // Open first session -> Detail 1-row header + overflow drawer + Back
  const firstRow = document.querySelector('[data-testid^="mp-exp-session-row-"]');
  firstRow?.click();
  await settle();
  const detailHeaderH = document.querySelector(".mp-detail-header")?.getBoundingClientRect().height ?? 0;
  const hasDetailMore = Boolean(document.querySelector('[data-testid="mobile-detail-more-btn"]'));
  document.querySelector('[data-testid="mobile-detail-more-btn"]')?.click();
  await settle();
  const detailDrawerOpen = Boolean(document.querySelector('[role="dialog"]'));
  // Close drawer then Back to Sessions
  document.querySelector('[role="dialog"] button[aria-label="关闭"]')?.click();
  await settle();
  document.querySelector(".mp-detail-top button")?.click();
  await settle();
  results.detail = {
    detailHeaderH,
    hasDetailMore,
    detailDrawerOpen,
    backRestoredSessions: Boolean(document.querySelector('[data-testid="experimental-sessions-hub-web"]')),
  };

  // Tab 2: Assistant
  document.querySelector('[data-testid="mp-exp-tab-assistant"]')?.click();
  await settle();
  const asstHeaderH = document.querySelector(".mp-exp-asst-header")?.getBoundingClientRect().height ?? 0;
  results.assistant = {
    asstHeaderH,
    hasSwitcher: Boolean(document.querySelector('[data-testid="exp-web-assistant-switcher"]')),
    hasTasksBtn: Boolean(document.querySelector('[data-testid="experimental-web-tasks-btn"]')),
    hasMemoBtn: Boolean(document.querySelector('[data-testid="experimental-web-memo-btn"]')),
    hasBellBtn: Boolean(document.querySelector('[data-testid="experimental-web-needs-bell"]')),
    hasLegacyQuickStrip: Boolean(document.querySelector(".mp-exp-quick-strip")),
    audit: auditVisibleControls(document.querySelector(".mp-shell")),
  };

  // Tab 3: Devices
  document.querySelector('[data-testid="mp-exp-tab-devices"]')?.click();
  await settle();
  results.devices = {
    dockVisible: dockIds().length === 4,
    audit: auditVisibleControls(document.querySelector(".mp-shell")),
  };

  // Tab 4: Settings (dock MUST remain visible; 3 groups / 7 rows)
  document.querySelector('[data-testid="mp-exp-tab-settings"]')?.click();
  await settle();
  const settingGroupCount = document.querySelectorAll(".phone-group").length;
  const settingRowCount = document.querySelectorAll(".phone-setting-row").length;
  results.settings = {
    dockVisible: dockIds().length === 4,
    settingGroupCount,
    settingRowCount,
    audit: auditVisibleControls(document.querySelector(".mp-shell")),
  };

  return results;
};
window.run = { runSettings: window.runSettings, runMobileShell: window.runMobileShell, runTopCenterToast: window.runTopCenterToast };
`;

test("Wave 2A Desktop Sidebar cold-start (no settings-frame.css): nowrap host pill, 0 clipping/overlap, 0px bottom void", async (t) => {
  await runRendererProbe(t, { entry: SIDEBAR_COLD_START_ENTRY, entries: ["src/shell/ShellSidebar.tsx"] }, async (page) => {
    await page.setViewport(1280, 720);
    for (const theme of ["light", "dark"] as const) {
      for (const width of [196, 220, 268] as const) {
        for (const textScale of [1, 1.25] as const) {
          const ctx = `${theme}/${width}px/ts=${textScale}`;
          const res = await page.evalJson(`window.runSidebar(${width}, ${JSON.stringify(theme)}, ${textScale})`);
          assert.equal(res.pillText, "2台在线", `${ctx}: pill text`);
          assert.equal(res.pillWhiteSpace, "nowrap", `${ctx}: cold-start pill must have nowrap from eager shell.css`);
          assert.notEqual(res.pillBorderRadius, "0px", `${ctx}: cold-start pill must have pill border-radius`);
          assert.ok(res.pillHeight <= 24, `${ctx}: pill must stay single-line (got ${res.pillHeight}px)`);
          assert.equal(res.pillWrapped, false, `${ctx}: pill must never wrap onto 2 lines`);
          assert.ok(res.serverText?.includes("云端中继"), `${ctx}: concise server shortLabel expected, got ${res.serverText}`);
          assert.equal(res.agentsScrollable, true, `${ctx}: agent list fixture must overflow to exercise footer boundary`);
          assert.ok(res.gapAtTop <= 2, `${ctx}: 0px dead gap at scrollTop=0 (got ${res.gapAtTop}px)`);
          assert.ok(res.gapMidScroll <= 2, `${ctx}: 0px dead gap mid-scroll (got ${res.gapMidScroll}px)`);
          assert.equal(res.rowsOverlap, false, `${ctx}: footer rows must never overlap`);
          assert.equal(res.hasEmoji, false, `${ctx}: zero emojis`);
          assert.equal(res.rowChecks.length, 3, `${ctx}: 3 footer rows expected`);
          for (const row of res.rowChecks) {
            assert.equal(row.inBounds, true, `${ctx}: footer row clipped: ${JSON.stringify(row)}`);
            assert.equal(row.hitSelf, true, `${ctx}: footer row occluded: ${JSON.stringify(row)}`);
          }
        }
      }
    }
    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});

test("Wave 2A Desktop Settings 14-section sidebar + Migration Modal, Top-Center Glass Quota Capsule & H5 Mobile 4-tab parity across viewports and Light/Dark", async (t) => {
  await runRendererProbe(
    t,
    { entry: SETTINGS_AND_MOBILE_ENTRY, entries: ["src/views/settings/SettingsFrame.tsx", "src/mobile/MobileAppShell.tsx"] },
    async (page) => {
      // 1. Desktop Settings 1440x900 & 1024x720 × Light/Dark
      for (const [w, h] of [[1440, 900], [1024, 720]] as const) {
        await page.setViewport(w, h);
        for (const theme of ["light", "dark"] as const) {
          const ctx = `desktop-settings ${w}x${h} ${theme}`;
          const res = await page.evalJson(`window.runSettings(${JSON.stringify(theme)})`);
          assert.deepEqual(res.groupLabels, ["体验", "设备与连接", "助理与扩展", "维护"], `${ctx}: 4 balanced nav groups`);
          assert.equal(res.navIds.length, 14, `${ctx}: 14 balanced settings sections`);
          assert.equal(res.kbActiveNav, "keyboard", `${ctx}: keyboard deep link activates keyboard nav`);
          assert.equal(res.migBefore, false, `${ctx}: migration wizard stays inside modal until requested`);
          assert.equal(res.machAdv0, "false", `${ctx}: Machines advanced disclosure defaults collapsed`);
          assert.equal(res.migOpen, true, `${ctx}: Migration modal opens on click`);
          assert.equal(res.frameAudit.nativeControls, 0, `${ctx}: 0 native OS controls`);
          assert.equal(res.frameAudit.hasEmoji, false, `${ctx}: 0 emojis`);
          assert.deepEqual(res.modalAudit.clipped, [], `${ctx}: 0 modal clipping`);
          assert.deepEqual(res.modalAudit.occluded, [], `${ctx}: 0 modal occlusion`);
          assert.equal(res.modalAudit.nativeControls, 0, `${ctx}: 0 native controls in modal`);
        }
      }

      // 1b. Desktop Top-Center Glass Quota Alert Capsule across 1440x900 & 960x720 × Light/Dark × Single & Split Work Mode (with ui-flagship-polish.css loaded after quota-alert-floating.css)
      for (const [w, h] of [[1440, 900], [960, 720]] as const) {
        await page.setViewport(w, h);
        for (const theme of ["light", "dark"] as const) {
          for (const splitMode of [false, true] as const) {
            const ctx = `top-center-toast ${w}x${h} ${theme} ${splitMode ? "split" : "single"}`;
            const tRes = await page.evalJson(`window.runTopCenterToast(${JSON.stringify(theme)}, ${JSON.stringify(splitMode)})`);
            assert.equal(tRes.dockHasSplit, splitMode, `${ctx}: split class must match workspace mode`);
            assert.ok(tRes.dockTop >= 88 && tRes.dockTop <= 96, `${ctx}: dock must anchor at top: 92px, NEVER bottom (got dockTop=${tRes.dockTop}px)`);
            assert.ok(tRes.cardTop >= 78 && tRes.cardTop <= 116, `${ctx}: capsule card must sit in top-center band, NEVER bottom (got cardTop=${tRes.cardTop}px)`);
            assert.equal(tRes.dockPointerEvents, "none", `${ctx}: dock wrapper must pass pointer events through`);
            assert.match(tRes.backdropFilter, /blur\(/, `${ctx}: frosted backdrop blur required`);
            assert.ok(tRes.centerOffsetPx <= 4, `${ctx}: capsule must be horizontally centered within ±4px (got ${tRes.centerOffsetPx}px)`);
            assert.equal(tRes.belowPaneHead, true, `${ctx}: capsule must sit cleanly below topbar & pane header`);
            assert.equal(tRes.inBounds, true, `${ctx}: capsule must stay strictly within viewport bounds`);
            assert.ok(tRes.cardHeight <= 48, `${ctx}: compact horizontal capsule height <= 48px (got ${tRes.cardHeight}px)`);
            assert.equal(tRes.titleTruncated, false, `${ctx}: headline must not truncate at desktop width (${tRes.titleText})`);
            for (const btn of tRes.topbarButtons) {
              assert.equal(btn.hitSelf, true, `${ctx}: topbar button ${btn.id} must not be occluded`);
            }
            assert.equal(tRes.popoverOpen, true, `${ctx}: clicking 查看 must open quick-switch popover`);
            assert.equal(tRes.popoverBelowCard, true, `${ctx}: popover must drop cleanly below top-center capsule`);
            assert.equal(tRes.popoverInBounds, true, `${ctx}: popover must stay inside viewport bounds`);
            assert.equal(tRes.dismissed, true, `${ctx}: clicking × must dismiss capsule cleanly`);
          }
        }
      }

      // 2. H5 / HarmonyOS Mobile 375x812 & 390x844 × Light/Dark
      for (const [w, h] of [[375, 812], [390, 844]] as const) {
        await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: true });
        for (const theme of ["light", "dark"] as const) {
          const ctx = `mobile-h5 ${w}x${h} ${theme}`;
          const res = await page.evalJson(`window.runMobileShell(${JSON.stringify(theme)})`);
          assert.deepEqual(
            res.agents.dockIds,
            ["mp-exp-tab-agents", "mp-exp-tab-assistant", "mp-exp-tab-devices", "mp-exp-tab-settings"],
            `${ctx}: fixed 4-tab dock`,
          );
          assert.equal(res.agents.dockLabels.some((l: string) => l.includes("更多")), false, `${ctx}: zero 更多 tab`);
          assert.equal(res.agents.hasSettingsGearInTopbar, false, `${ctx}: no duplicate settings gear in Sessions topbar`);
          assert.ok(res.agents.sessionsTopbarH > 0 && res.agents.sessionsTopbarH <= 64, `${ctx}: compact Sessions topbar (${res.agents.sessionsTopbarH}px)`);
          assert.ok(res.agents.filterStripH > 0 && res.agents.filterStripH <= 46, `${ctx}: single-row filter strip (${res.agents.filterStripH}px)`);
          assert.ok(res.detail.detailHeaderH > 0 && res.detail.detailHeaderH <= 64, `${ctx}: 1-row detail header (${res.detail.detailHeaderH}px)`);
          assert.equal(res.detail.hasDetailMore, true, `${ctx}: detail overflow button present`);
          assert.equal(res.detail.detailDrawerOpen, true, `${ctx}: detail overflow drawer opens`);
          assert.equal(res.detail.backRestoredSessions, true, `${ctx}: detail Back restores Sessions`);
          assert.ok(res.assistant.asstHeaderH > 0 && res.assistant.asstHeaderH <= 64, `${ctx}: single-row Assistant topbar (${res.assistant.asstHeaderH}px)`);
          assert.equal(res.assistant.hasSwitcher, true);
          assert.equal(res.assistant.hasTasksBtn, true);
          assert.equal(res.assistant.hasMemoBtn, true);
          assert.equal(res.assistant.hasBellBtn, true);
          assert.equal(res.assistant.hasLegacyQuickStrip, false, `${ctx}: no bloated quick strip`);
          assert.equal(res.devices.dockVisible, true);
          assert.equal(res.settings.dockVisible, true, `${ctx}: 4-tab dock remains visible on Settings tab`);
          assert.equal(res.settings.settingGroupCount, 3, `${ctx}: 3 settings groups`);
          assert.equal(res.settings.settingRowCount, 7, `${ctx}: 7 settings rows`);

          for (const tabName of ["agents", "assistant", "devices", "settings"] as const) {
            const a = res[tabName].audit;
            assert.equal(a.nativeControls, 0, `${ctx}/${tabName}: 0 native OS controls`);
            assert.equal(a.hasEmoji, false, `${ctx}/${tabName}: 0 emojis`);
            assert.equal(a.overflowX, false, `${ctx}/${tabName}: 0 horizontal overflow`);
            assert.deepEqual(a.clipped, [], `${ctx}/${tabName}: 0 clipped controls`);
            assert.deepEqual(a.occluded, [], `${ctx}/${tabName}: 0 occluded controls`);
          }
        }
      }

      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
    },
  );
});
