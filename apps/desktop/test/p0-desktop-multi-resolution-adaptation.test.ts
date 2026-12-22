/**
 * Permanent P0 Real Headless Chrome Multi-Resolution & 5K2K Ultrawide Adaptation Suite (TICK-B6-3):
 * Boots real Vite-served Desktop app in Headless Chromium across:
 *   960×720 | 1280×800 | 1440×900 | 1920×1080 | 2560×1080@dpr=2 (5K2K) | 3440×1440
 *   × Light & Dark themes + embedded 760px split-pane @container collapse inside a 1920px window!
 *
 * ZERO `readFileSync`, ZERO `.tsx`/`.css` source-grep! Every assertion measures real computed
 * geometry, bounding boxes, and `elementFromPoint` hit-tests in Chromium.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { addDaysToDateKey, formatDateKey, type TaskCard } from "../src/lib/taskBoardStore.ts";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;
const FLOATING_PIP_WIDTH_PX = 352;
const FLOATING_PIP_HEIGHT_PX = 220;
const FLOATING_PIP_TOP_PX = 38;
const FLOATING_PIP_RIGHT_PX = 12;
const MIN_ULTRAWIDE_FOCUS_UTILIZATION = 0.74;
const MAX_CENTER_BALANCE_DELTA_PX = 24;
const MAX_HERO_GRID_EDGE_DELTA_PX = 4;
const MAX_WEEK_COL_WIDTH_PX = 340;
const MIN_ULTRAWIDE_SETTINGS_WIDTH_PX = 1150;
const MIN_ULTRAWIDE_MARKETPLACE_COLS = 3;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

interface ViewportSpec {
  label: string;
  width: number;
  height: number;
  dpr: number;
  ultrawide?: boolean;
  narrow?: boolean;
}

const VIEWPORTS: readonly ViewportSpec[] = [
  { label: "960x720", width: 960, height: 720, dpr: 1, narrow: true },
  { label: "1280x800", width: 1280, height: 800, dpr: 1 },
  { label: "1440x900", width: 1440, height: 900, dpr: 1 },
  { label: "1920x1080", width: 1920, height: 1080, dpr: 1 },
  { label: "2560x1080@2x-5K2K", width: 2560, height: 1080, dpr: 2, ultrawide: true },
  { label: "3440x1440", width: 3440, height: 1440, dpr: 1, ultrawide: true },
];

function buildMultiResDataset(todayKey: string, nowTs: number): TaskCard[] {
  const yesterdayKey = addDaysToDateKey(todayKey, -1);
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  return [
    {
      id: "mr-overdue",
      title: "补齐超宽屏适配验收报告",
      dateKey: yesterdayKey,
      executor: "human",
      status: "todo",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 900_000,
      updatedAt: nowTs - 800_000,
    },
    {
      id: "mr-human-1",
      title: "审查桌面端多分辨率网格响应",
      goal: "检查 960px 分屏到 5K2K 超宽屏留白比例",
      dateKey: todayKey,
      scheduledTime: "10:00-11:30",
      executor: "human",
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 600_000,
      updatedAt: nowTs - 50_000,
    },
    {
      id: "mr-human-2",
      title: "联调设置弹窗与扩展市场三栏布局",
      dateKey: todayKey,
      scheduledTime: "14:00-15:00",
      executor: "human",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 500_000,
      updatedAt: nowTs - 40_000,
    },
    {
      id: "mr-tomorrow",
      title: "明日发布前最终实机走查",
      dateKey: tomorrowKey,
      scheduledTime: "09:30",
      executor: "human",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 400_000,
      updatedAt: nowTs - 30_000,
    },
    {
      id: "mr-asst-done",
      title: "每日早间待办与项目速览",
      dateKey: tomorrowKey,
      scheduledTime: "09:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      createdAt: nowTs - 800_000,
      updatedAt: nowTs - 200_000,
    },
    {
      id: "mr-asst-pending",
      title: "晚报：全网技术热点汇总",
      dateKey: todayKey,
      scheduledTime: "21:00",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["21:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 700_000,
      updatedAt: nowTs - 100_000,
    },
  ];
}

function buildInitScript(theme: "light" | "dark", storageKey: string, payload: string): string {
  return `
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
      server: "demo://local",
      lastServer: "demo://local",
      deviceName: "MultiRes QA Mac",
      deviceId: "demo-multires-viewer",
      token: "demo-token"
    }));
    localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
      theme: ${JSON.stringify(theme)},
      onboarding: "done",
      tutorialStatus: 2,
      h5LayoutMode: "desktop"
    }));
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(payload)});
  `;
}

describe("P0 TICK-B6-3: Desktop Multi-Resolution & 5K2K Ultrawide Container-Query Adaptation", () => {
  test("Real Headless Chrome across 6 resolutions (960x720..5K2K..3440x1440) × Light/Dark + 760px split @container collapse + PiP 0-occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-multires-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: CLEANUP_MAX_RETRIES,
        retryDelay: CLEANUP_RETRY_DELAY_MS,
      });
    });

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const appUrl = `http://127.0.0.1:${vitePort}/`;

    browser = await HeadlessCdpSession.launch(chromeBin);
    const todayKey = formatDateKey();
    const nowTs = Date.now();
    const dataset = buildMultiResDataset(todayKey, nowTs);
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < dataset.length; i += 1) {
      const task = dataset[i]!;
      entries[`task:${task.id}`] = {
        kind: "task",
        id: task.id,
        version: i + 1,
        savedAt: nowTs,
        mutation: `mr-seed-${i + 1}`,
        value: task,
      };
    }

    const demoOwnerKey = JSON.stringify(["demo://local", "demo-multires-viewer"]);
    const boardStorageKey = `herdr-pocket-task-board-v1:${demoOwnerKey}`;
    const boardPayload = JSON.stringify({
      board: { cursor: dataset.length, entries },
      feeds: [],
    });

    let initScriptId: string | null = null;
    const bootApp = async (theme: "light" | "dark", vp: ViewportSpec) => {
      if (initScriptId) {
        await browser!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: initScriptId });
        initScriptId = null;
      }
      await browser!.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }],
      });
      await browser!.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.dpr,
        mobile: false,
      });
      const added = await browser!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: buildInitScript(theme, boardStorageKey, boardPayload),
      });
      initScriptId = added.identifier;
      await browser!.goto(appUrl);
      await browser!.waitFor(`(() => {
        const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
        if (later instanceof HTMLElement) later.click();
        return Boolean(document.querySelector('[data-testid="sidebar-tasks-entry"]'));
      })()`);
      await browser!.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    };

    const setViewportAndSettle = async (vp: ViewportSpec) => {
      await browser!.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.dpr,
        mobile: false,
      });
      await browser!.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    };

    for (const theme of ["light", "dark"] as const) {
      // Boot once per theme at 2560x1080@2x and test all 6 resolutions + surfaces cleanly
      await bootApp(theme, VIEWPORTS[4]!);

      // Open TaskBoard -> Today Focus
      await browser.evalJson(`document.querySelector('[data-testid="sidebar-tasks-entry"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-board-view-focus"]'))`);
      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-focus"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-focus-view"]'))`);

      for (const vp of VIEWPORTS) {
        const tag = `${theme} ${vp.label}`;
        await setViewportAndSettle(vp);

        const focusMetrics = await browser.evalJson(`(() => {
          const scroll = document.querySelector('[data-testid="task-focus-view"]');
          const inner = scroll?.querySelector(".tb-focus-inner");
          const hero = document.querySelector('[data-testid="task-focus-hero"]');
          const grid = scroll?.querySelector(".tb-focus-grid");
          const human = document.querySelector('[data-testid="task-focus-human-lane"]');
          const rail = scroll?.querySelector(".tb-focus-rail");
          const tabs = [...document.querySelectorAll(".tb-filter-pill")];
          const sr = scroll.getBoundingClientRect();
          const ir = inner.getBoundingClientRect();
          const hr = hero.getBoundingClientRect();
          const gr = grid.getBoundingClientRect();
          const humR = human.getBoundingClientRect();
          const railR = rail.getBoundingClientRect();

          // PiP occlusion probe (352x220 top-right)
          const pip = document.createElement("div");
          pip.setAttribute("data-testid", "qa-pip-probe-multires");
          pip.style.cssText = [
            "position:fixed",
            "top:${FLOATING_PIP_TOP_PX}px",
            "right:${FLOATING_PIP_RIGHT_PX}px",
            "width:${FLOATING_PIP_WIDTH_PX}px",
            "height:${FLOATING_PIP_HEIGHT_PX}px",
            "z-index:90",
            "pointer-events:auto",
          ].join(";");
          document.body.appendChild(pip);
          const pipFailures = [];
          try {
            const sels = [
              '[data-testid="task-board-view-focus"]',
              '[data-testid="task-board-view-month"]',
              '[data-testid="task-board-view-week"]',
              '[data-testid="task-board-view-agenda"]',
              '[data-testid="task-board-new-btn"]',
              '[data-testid="task-filter-all"]',
              '[data-testid="task-filter-mine"]',
              '[data-testid="task-filter-routine"]',
              '[data-testid="task-filter-group"]',
              '[data-testid="task-focus-progress"]',
              '[data-testid="task-focus-quick-input"]',
              '[data-testid="task-focus-quick-submit"]',
              '[data-testid="task-focus-new-detail-btn"]',
              '[data-testid="task-focus-postpone-overdue"]',
            ];
            for (const sel of sels) {
              const el = document.querySelector(sel);
              if (!(el instanceof HTMLElement)) {
                pipFailures.push(sel + ":missing");
                continue;
              }
              const r = el.getBoundingClientRect();
              if (r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5) {
                pipFailures.push(sel + ":clipped");
                continue;
              }
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
                pipFailures.push(sel + ":occluded-by:" + (hit ? (hit.getAttribute("data-testid") || hit.className || hit.tagName) : "null"));
              }
            }
          } finally {
            pip.remove();
          }

          return {
            stageW: sr.width,
            innerW: ir.width,
            utilization: ir.width / sr.width,
            leftMargin: ir.left - sr.left,
            rightMargin: sr.right - ir.right,
            heroRightDelta: Math.abs(hr.right - gr.right),
            overflowX: scroll.scrollWidth > scroll.clientWidth + 2,
            isSingleCol: railR.top >= humR.bottom - 2,
            railW: railR.width,
            tabRadii: tabs.map((t) => getComputedStyle(t).borderRadius),
            pipFailures,
          };
        })()`);

        assert.equal(focusMetrics.overflowX, false, `${tag}: TaskFocus must have 0 horizontal overflow`);
        assert.ok(
          focusMetrics.heroRightDelta <= MAX_HERO_GRID_EDGE_DELTA_PX,
          `${tag}: .tb-focus-hero right edge must align with .tb-focus-grid within ${MAX_HERO_GRID_EDGE_DELTA_PX}px, got ${focusMetrics.heroRightDelta}px`,
        );
        assert.deepEqual(
          focusMetrics.tabRadii,
          ["0px", "0px", "0px", "0px"],
          `${tag}: source filter tabs must stay borderless underline (borderRadius=0px)`,
        );
        assert.deepEqual(focusMetrics.pipFailures, [], `${tag}: zero PiP occlusion or clipping on Focus controls`);

        if (vp.ultrawide) {
          assert.ok(
            focusMetrics.utilization >= MIN_ULTRAWIDE_FOCUS_UTILIZATION,
            `${tag}: ultrawide Focus utilization ${(focusMetrics.utilization * 100).toFixed(1)}% < ${MIN_ULTRAWIDE_FOCUS_UTILIZATION * 100}% (inner=${focusMetrics.innerW}, stage=${focusMetrics.stageW})`,
          );
          assert.ok(
            Math.abs(focusMetrics.leftMargin - focusMetrics.rightMargin) <= MAX_CENTER_BALANCE_DELTA_PX,
            `${tag}: ultrawide Focus margins unbalanced: L=${focusMetrics.leftMargin.toFixed(1)}, R=${focusMetrics.rightMargin.toFixed(1)}`,
          );
          assert.equal(focusMetrics.isSingleCol, false, `${tag}: ultrawide Focus must stay spacious 2-col`);
          assert.ok(focusMetrics.railW >= 400, `${tag}: ultrawide right rail should be >= 400px, got ${focusMetrics.railW}`);
        }
        if (vp.narrow) {
          assert.equal(focusMetrics.isSingleCol, true, `${tag}: 960x720 narrow viewport must collapse Focus grid to 1 column`);
        }
      }

      // Embedded 760px split container inside a 1920x1080 window: proves genuine @container collapse!
      await setViewportAndSettle(VIEWPORTS[3]!);
      const splitContainerAudit = await browser.evalJson(`(() => {
        const root = document.querySelector('[data-testid="task-board-view"]');
        const prevW = root.style.width;
        const prevMaxW = root.style.maxWidth;
        root.style.width = "760px";
        root.style.maxWidth = "760px";
        const scroll = document.querySelector('[data-testid="task-focus-view"]');
        const human = document.querySelector('[data-testid="task-focus-human-lane"]');
        const rail = scroll.querySelector(".tb-focus-rail");
        const humR = human.getBoundingClientRect();
        const railR = rail.getBoundingClientRect();
        const res = {
          windowW: window.innerWidth,
          rootW: root.getBoundingClientRect().width,
          isSingleCol: railR.top >= humR.bottom - 2,
          overflowX: scroll.scrollWidth > scroll.clientWidth + 2,
        };
        root.style.width = prevW;
        root.style.maxWidth = prevMaxW;
        return res;
      })()`);
      assert.equal(splitContainerAudit.windowW, 1920);
      assert.ok(Math.abs(splitContainerAudit.rootW - 760) <= 2);
      assert.equal(
        splitContainerAudit.isSingleCol,
        true,
        `${theme}: 760px split container inside 1920px window MUST collapse Focus grid to 1 col via @container`,
      );
      assert.equal(splitContainerAudit.overflowX, false, `${theme}: 760px split container must have 0 horizontal overflow`);

      // Week view column bound & Agenda fluid ultrawide check at 2560x1080@2x
      await setViewportAndSettle(VIEWPORTS[4]!);
      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-week"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-week-layout"]'))`);
      const weekMaxCol = await browser.evalJson(`Math.max(0, ...[...document.querySelectorAll(".tb-col")].map((c) => Math.round(c.getBoundingClientRect().width)))`);
      assert.ok(weekMaxCol > 0 && weekMaxCol <= MAX_WEEK_COL_WIDTH_PX, `${theme}: 5K2K week maxColWidth=${weekMaxCol}px > ${MAX_WEEK_COL_WIDTH_PX}px`);

      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-agenda"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-agenda-view"]'))`);
      const agendaUltrawide = await browser.evalJson(`(() => {
        const sc = document.querySelector('[data-testid="task-agenda-view"]');
        const inner = sc.querySelector(".tb-agenda-inner");
        const sr = sc.getBoundingClientRect();
        const ir = inner.getBoundingClientRect();
        return {
          innerW: ir.width,
          balanceDelta: Math.abs((ir.left - sr.left) - (sr.right - ir.right)),
        };
      })()`);
      assert.ok(agendaUltrawide.innerW > 1100, `${theme}: 5K2K agenda must expand beyond legacy 920px, got ${agendaUltrawide.innerW}px`);
      assert.ok(agendaUltrawide.balanceDelta <= 16, `${theme}: 5K2K agenda must stay centered, delta=${agendaUltrawide.balanceDelta}px`);

      // Settings Frame + Extension Marketplace: 2560x1080@2x (>= 1150px wide, >= 3 cols) & 960x720 (0 clipping)
      await browser.evalJson(`(() => {
        const btn = document.querySelector('[data-testid="sidebar-settings-btn"]') ||
          [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || b.textContent || "").includes("设置"));
        if (btn instanceof HTMLElement) btn.click();
      })()`);
      await browser.waitFor(`Boolean(document.querySelector(".settings-frame"))`);
      await browser.evalJson(`(() => {
        const nav = [...document.querySelectorAll(".settings-frame .sf-nav-item")].find((b) => (b.textContent || "").includes("扩展") || (b.textContent || "").includes("插件"));
        if (nav instanceof HTMLElement) nav.click();
      })()`);
      await browser.waitFor(`Boolean(document.querySelector(".sdk-catalog-grid"))`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const settings5k = await browser.evalJson(`(() => {
        const frame = document.querySelector(".settings-frame");
        const grid = document.querySelector(".sdk-catalog-grid");
        const fr = frame.getBoundingClientRect();
        const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length;
        return {
          width: fr.width,
          height: fr.height,
          cols,
          clipped: fr.left < 0 || fr.top < 0 || fr.right > window.innerWidth + 1 || fr.bottom > window.innerHeight + 1,
        };
      })()`);
      assert.ok(
        settings5k.width >= MIN_ULTRAWIDE_SETTINGS_WIDTH_PX,
        `${theme}: 5K2K SettingsFrame width ${settings5k.width}px < ${MIN_ULTRAWIDE_SETTINGS_WIDTH_PX}px`,
      );
      assert.ok(
        settings5k.cols >= MIN_ULTRAWIDE_MARKETPLACE_COLS,
        `${theme}: 5K2K Marketplace .sdk-catalog-grid cols ${settings5k.cols} < ${MIN_ULTRAWIDE_MARKETPLACE_COLS}`,
      );
      assert.equal(settings5k.clipped, false, `${theme}: 5K2K SettingsFrame must not clip`);

      // Narrow 960x720 check on SettingsFrame
      await setViewportAndSettle(VIEWPORTS[0]!);
      const settingsNarrow = await browser.evalJson(`(() => {
        const frame = document.querySelector(".settings-frame");
        const body = document.querySelector(".settings-frame .sf-body");
        const fr = frame.getBoundingClientRect();
        return {
          width: fr.width,
          maxAllowed: window.innerWidth - 32 + 1,
          clipped: fr.left < 0 || fr.top < 0 || fr.right > window.innerWidth + 1 || fr.bottom > window.innerHeight + 1,
          overflowX: body.scrollWidth > body.clientWidth + 2,
        };
      })()`);
      assert.ok(settingsNarrow.width <= settingsNarrow.maxAllowed, `${theme}: 960x720 SettingsFrame width ${settingsNarrow.width}px > ${settingsNarrow.maxAllowed}px`);
      assert.equal(settingsNarrow.clipped, false, `${theme}: 960x720 SettingsFrame must not clip`);
      assert.equal(settingsNarrow.overflowX, false, `${theme}: 960x720 SettingsFrame must have 0 horizontal overflow`);

      // Close SettingsFrame
      await browser.evalJson(`document.querySelector(".settings-frame .sf-close").click()`);
      await browser.waitFor(`!document.querySelector(".settings-frame")`);

      // Back to 2560x1080@2x: check Top Tab Bar fluid width + Agent ChatUI (.t3-chat-column & .t3-composer-shell)
      // Open the demo space, switch to single-pane tab (tb2) to verify full-stage 5K2K widening, then switch to 2-pane split tab (tb1) to verify @container chat-stage!
      await setViewportAndSettle(VIEWPORTS[4]!);
      await browser.evalJson(`(() => {
        const agentRow = document.querySelector(".v3-agent");
        if (agentRow instanceof HTMLElement) agentRow.click();
      })()`);
      await browser.waitFor(`document.querySelectorAll(".v3-tab-scroll > .v3-tab").length >= 2`);
      // Click tabs until a single-pane agent tab (1 .v3-pane) is active
      await browser.evalJson(`(() => {
        const tabs = [...document.querySelectorAll(".v3-tab-scroll > .v3-tab")];
        const target = tabs[1] || tabs[0];
        if (target instanceof HTMLElement) target.click();
      })()`);
      await browser.waitFor(`document.querySelectorAll(".v3-tab-layer.is-active .v3-pane").length === 1`);
      // Ensure ChatUI mode is active inside the active tab if agent opened in terminal mode
      await browser.evalJson(`(() => {
        const activeLayer = document.querySelector(".v3-tab-layer.is-active");
        const chatBtn = [...(activeLayer?.querySelectorAll("button") || [])].find((b) => (b.textContent || "").trim() === "对话" || (b.getAttribute("aria-label") || "").includes("对话"));
        if (chatBtn instanceof HTMLElement) chatBtn.click();
      })()`);
      await browser.waitFor(`Boolean(document.querySelector(".v3-tab-layer.is-active .chat-pane-layer.is-active .t3-chat-column"))`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const chatAndTab5k = await browser.evalJson(`(() => {
        const tab = document.querySelector(".v3-tab-scroll > .v3-tab");
        const tabLabel = tab?.querySelector(".v3-tab-label");
        const layer = document.querySelector(".v3-tab-layer.is-active .chat-pane-layer.is-active");
        const col = layer?.querySelector(".t3-chat-column");
        const comp = layer?.querySelector(".t3-composer-shell");
        const lr = layer.getBoundingClientRect();
        const cr = col.getBoundingClientRect();
        const mr = comp.getBoundingClientRect();
        return {
          tabMaxW: parseFloat(getComputedStyle(tab).maxWidth) || 0,
          tabLabelMaxW: tabLabel ? getComputedStyle(tabLabel).maxWidth : "",
          layerW: lr.width,
          colW: cr.width,
          compW: mr.width,
          colBalanceDelta: Math.abs((cr.left - lr.left) - (lr.right - cr.right)),
          compBalanceDelta: Math.abs((mr.left - lr.left) - (lr.right - mr.right)),
        };
      })()`);
      assert.ok(chatAndTab5k.tabMaxW >= 260, `${theme}: 5K2K .v3-tab max-width should expand >= 260px, got ${chatAndTab5k.tabMaxW}px`);
      assert.equal(chatAndTab5k.tabLabelMaxW, "100%", `${theme}: .v3-tab-label must not stay capped at 170px`);
      assert.ok(chatAndTab5k.layerW >= 1800, `${theme}: single-pane 5K2K chat layer should span full stage, got ${chatAndTab5k.layerW}px`);
      assert.ok(chatAndTab5k.colW > 950, `${theme}: 5K2K .t3-chat-column must widen beyond legacy 768px, got ${chatAndTab5k.colW}px`);
      assert.ok(chatAndTab5k.compW > 950, `${theme}: 5K2K .t3-composer-shell must widen beyond legacy 768px, got ${chatAndTab5k.compW}px`);
      assert.ok(chatAndTab5k.colBalanceDelta <= 20, `${theme}: 5K2K .t3-chat-column must stay centered, delta=${chatAndTab5k.colBalanceDelta}px`);
      assert.ok(chatAndTab5k.compBalanceDelta <= 20, `${theme}: 5K2K .t3-composer-shell must stay centered, delta=${chatAndTab5k.compBalanceDelta}px`);

      // Also verify 2-pane split tab (tab 0) sizes .t3-chat-column & .t3-composer-shell via @container chat-stage (NOT viewport!)
      await browser.evalJson(`(() => {
        const tabs = [...document.querySelectorAll(".v3-tab-scroll > .v3-tab")];
        if (tabs[0] instanceof HTMLElement) tabs[0].click();
      })()`);
      await browser.waitFor(`document.querySelectorAll(".v3-tab-layer.is-active .v3-pane").length >= 2`);
      await browser.evalJson(`(() => {
        const activeLayer = document.querySelector(".v3-tab-layer.is-active");
        const chatBtn = [...(activeLayer?.querySelectorAll("button") || [])].find((b) => (b.textContent || "").trim() === "对话" || (b.getAttribute("aria-label") || "").includes("对话"));
        if (chatBtn instanceof HTMLElement) chatBtn.click();
      })()`);
      await browser.waitFor(`Boolean(document.querySelector(".v3-tab-layer.is-active .v3-pane .chat-pane-layer.is-active .t3-chat-column"))`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const splitChatCheck = await browser.evalJson(`(() => {
        const layer = document.querySelector(".v3-tab-layer.is-active .v3-pane .chat-pane-layer.is-active");
        const col = layer?.querySelector(".t3-chat-column");
        const comp = layer?.querySelector(".t3-composer-shell");
        if (!layer || !col || !comp) return null;
        const lr = layer.getBoundingClientRect();
        const cr = col.getBoundingClientRect();
        const mr = comp.getBoundingClientRect();
        return {
          layerW: lr.width,
          colW: cr.width,
          compW: mr.width,
          colCompDelta: Math.abs(cr.width - mr.width),
        };
      })()`);
      assert.ok(splitChatCheck, `${theme}: split chat pane must mount`);
      assert.ok(splitChatCheck.layerW < 1400, `${theme}: split chat pane width should be half stage, got ${splitChatCheck.layerW}px`);
      assert.ok(
        splitChatCheck.colW < 850 && splitChatCheck.compW < 850,
        `${theme}: split chat column (${splitChatCheck.colW}px) & composer (${splitChatCheck.compW}px) must size to split container via @container, not 5K2K viewport`,
      );
      assert.ok(
        splitChatCheck.colCompDelta <= 2,
        `${theme}: .t3-chat-column (${splitChatCheck.colW}px) and .t3-composer-shell (${splitChatCheck.compW}px) must align within 2px in split pane`,
      );

      // Switch to Pure Assistant stage and verify fluid ultrawide centering at 2560x1080@2x
      await browser.evalJson(`(() => {
        const entry = document.querySelector('[data-testid="mode-switch-assistant"]') ||
          document.querySelector(".v3-return-asst-pill");
        if (entry instanceof HTMLElement) entry.click();
      })()`);
      await browser.waitFor(`Boolean(document.querySelector('.assistant-pane-root[data-chatui-parity="1"] .asst-chat-column'))`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const asst5k = await browser.evalJson(`(() => {
        const root = document.querySelector('.assistant-pane-root[data-chatui-parity="1"]');
        const col = root.querySelector(".asst-chat-column");
        const comp = root.querySelector(".asst-composer-wrap");
        const rr = root.getBoundingClientRect();
        const cr = col.getBoundingClientRect();
        const mr = comp.getBoundingClientRect();
        return {
          colW: cr.width,
          compW: mr.width,
          colBalanceDelta: Math.abs((cr.left - rr.left) - (rr.right - cr.right)),
          compBalanceDelta: Math.abs((mr.left - rr.left) - (rr.right - mr.right)),
        };
      })()`);
      assert.ok(asst5k.colW > 900, `${theme}: 5K2K .asst-chat-column must widen beyond legacy 740px, got ${asst5k.colW}px`);
      assert.ok(asst5k.compW > 900, `${theme}: 5K2K .asst-composer-wrap must widen beyond legacy 740px, got ${asst5k.compW}px`);
      assert.ok(asst5k.colBalanceDelta <= 16, `${theme}: 5K2K .asst-chat-column must stay centered, delta=${asst5k.colBalanceDelta}px`);
      assert.ok(asst5k.compBalanceDelta <= 16, `${theme}: 5K2K .asst-composer-wrap must stay centered, delta=${asst5k.compBalanceDelta}px`);

      // Also verify narrow 960x720 PureAssistantStage fits cleanly with 0 horizontal overflow
      await setViewportAndSettle(VIEWPORTS[0]!);
      const asstNarrow = await browser.evalJson(`(() => {
        const root = document.querySelector('.assistant-pane-root[data-chatui-parity="1"]');
        const col = root.querySelector(".asst-chat-column");
        const rr = root.getBoundingClientRect();
        const cr = col.getBoundingClientRect();
        return {
          overflowX: root.scrollWidth > root.clientWidth + 2,
          colInside: cr.left >= rr.left - 1 && cr.right <= rr.right + 1,
        };
      })()`);
      assert.equal(asstNarrow.overflowX, false, `${theme}: 960x720 Assistant stage must have 0 horizontal overflow`);
      assert.equal(asstNarrow.colInside, true, `${theme}: 960x720 Assistant chat column must fit strictly inside stage`);
    }

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
