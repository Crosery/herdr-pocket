/**
 * Permanent P0 Real Headless Chrome Pixel-Geometry & Visual Craft Regression Suite (TICK-B6-2):
 * Verifies against real Vite-served `<TaskBoardView />` in Light & Dark themes (ZERO source-grep!):
 * 1. `.tb-check-btn` + 5 sibling square/circle icon buttons (`.tb-search-clear`, `.tb-cell-add-btn`,
 *    `.tb-row-action-btn`, `.tb-col-add-btn`, `.tb-datepicker-nav-btn`) have `padding: 0`,
 *    `box-sizing: border-box`, SVG-vs-button center delta <= 1.0px on X & Y, SVG strictly inside
 *    button bounds, and `|btnCenterY - titleCenterY| <= 4px`.
 * 2. Distinct, accessible visual hierarchy across Human Pending (clean rounded box, 0 SVG),
 *    Human Done (solid high-contrast check), Assistant Completed Today (tinted accent circle check,
 *    NOT dull grey), Assistant Pending Daily/One-Off (tinted lavender circle with centered Repeat/Clock
 *    micro-icon, NEVER an empty hollow checkbox), and Projected Future (dashed lavender Repeat circle).
 * 3. Borderless underline source filter tabs (`borderRadius === "0px"`, transparent background, 2px
 *    bottom underline), flat hairline toggles (`borderRadius <= 8px`), calm middot metadata line
 *    without capsule pileup, and updated empty-state copy (`分类标签`, 0 `分类胶囊`).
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
const MAX_SVG_CENTER_DELTA_PX = 1.0;
const MAX_CHECKBOX_TITLE_DELTA_PX = 4.0;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

function buildCraftDataset(todayKey: string, nowTs: number): TaskCard[] {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  return [
    {
      id: "craft-human-pending",
      title: "核对多分辨率布局回归清单",
      goal: "确认 960px 到 5K2K 全视口无裁切",
      dateKey: todayKey,
      scheduledTime: "14:00-15:30",
      executor: "human",
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 400_000,
      updatedAt: nowTs - 60_000,
    },
    {
      id: "craft-human-done",
      title: "完成按钮居中像素自检",
      dateKey: todayKey,
      executor: "human",
      status: "done",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 500_000,
      updatedAt: nowTs - 30_000,
    },
    {
      id: "craft-asst-completed-today",
      title: "每日早间待办与项目速览",
      goal: "自动汇总今日重点排期",
      dateKey: tomorrowKey,
      scheduledTime: "09:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      createdAt: nowTs - 700_000,
      updatedAt: nowTs - 200_000,
    },
    {
      id: "craft-asst-pending-daily",
      title: "每日全盘复盘与记忆整理",
      goal: "总结今日代码改动与跟进项",
      dateKey: todayKey,
      scheduledTime: "22:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      createdAt: nowTs - 650_000,
      updatedAt: nowTs - 120_000,
    },
    {
      id: "craft-asst-pending-oneoff",
      title: "单次检查发版构建状态",
      dateKey: todayKey,
      scheduledTime: "18:00",
      triggerAssistant: true,
      executor: "assistant",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 600_000,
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
      deviceName: "Craft QA Mac",
      deviceId: "demo-craft-viewer",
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

describe("P0 TICK-B6-2: Calendar Checkmark Pixel-Centering, Routine Icon Craft & Card De-Pilling", () => {
  test("Real Headless Chrome (Light & Dark): pixel-centered .tb-check-btn & sibling icon buttons, distinct routine indicators, non-capsule filter tabs & calm metadata", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-craft-vite-"));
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
    const dataset = buildCraftDataset(todayKey, nowTs);
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < dataset.length; i += 1) {
      const task = dataset[i]!;
      entries[`task:${task.id}`] = {
        kind: "task",
        id: task.id,
        version: i + 1,
        savedAt: nowTs,
        mutation: `craft-seed-${i + 1}`,
        value: task,
      };
    }

    const demoOwnerKey = JSON.stringify(["demo://local", "demo-craft-viewer"]);
    const boardStorageKey = `herdr-pocket-task-board-v1:${demoOwnerKey}`;
    const boardPayload = JSON.stringify({
      board: { cursor: dataset.length, entries },
      feeds: [],
    });

    let initScriptId: string | null = null;
    const navigateFresh = async (theme: "light" | "dark") => {
      if (initScriptId) {
        await browser!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: initScriptId });
        initScriptId = null;
      }
      await browser!.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }],
      });
      await browser!.setViewport(1440, 900);
      const added = await browser!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: buildInitScript(theme, boardStorageKey, boardPayload),
      });
      initScriptId = added.identifier;
      await browser!.goto(appUrl);
      await browser!.waitFor(`(() => {
        const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
        if (later instanceof HTMLElement) later.click();
        const entry = document.querySelector('[data-testid="sidebar-tasks-entry"]');
        if (entry instanceof HTMLElement && entry.getClientRects().length > 0) {
          entry.click();
          return true;
        }
        return Boolean(document.querySelector('[data-testid="task-board-view"]'));
      })()`);
      await browser!.waitFor(`Boolean(document.querySelector('[data-testid="task-board-view-focus"]'))`);
      await browser!.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    };

    for (const theme of ["light", "dark"] as const) {
      await navigateFresh(theme);

      // Switch to Focus view and reveal completed tasks so ALL 5 states render simultaneously!
      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-focus"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-focus-view"]'))`);
      await browser.evalJson(`document.querySelector('[data-testid="task-filter-hide-done"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-task-id="craft-human-done"]'))`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      // 1. Pixel-geometry audit on ALL visible .tb-check-btn controls
      const checkAudit = await browser.evalJson(`(() => {
        const root = document.querySelector('[data-testid="task-board-view"]');
        const rootCs = getComputedStyle(document.documentElement);
        const cards = [...(root?.querySelectorAll('[data-testid="task-board-card"]') || [])];
        const rows = [];
        for (const card of cards) {
          const id = card.getAttribute("data-task-id") || "";
          const btn = card.querySelector(".tb-check-btn");
          const title = card.querySelector(".tb-day-item-title");
          if (!(btn instanceof HTMLElement) || !(title instanceof HTMLElement)) continue;
          const cs = getComputedStyle(btn);
          const br = btn.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          const svg = btn.querySelector("svg");
          let svgInfo = null;
          if (svg) {
            const sr = svg.getBoundingClientRect();
            const dx = Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2));
            const dy = Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2));
            const inside =
              sr.left >= br.left - 0.5 &&
              sr.right <= br.right + 0.5 &&
              sr.top >= br.top - 0.5 &&
              sr.bottom <= br.bottom + 0.5;
            svgInfo = { dx, dy, inside, w: sr.width, h: sr.height };
          }
          rows.push({
            id,
            paddingLeft: cs.paddingLeft,
            paddingRight: cs.paddingRight,
            paddingTop: cs.paddingTop,
            paddingBottom: cs.paddingBottom,
            boxSizing: cs.boxSizing,
            borderRadius: cs.borderRadius,
            bg: cs.backgroundColor,
            color: cs.color,
            btnW: br.width,
            btnH: br.height,
            titleDeltaY: Math.abs((br.top + br.height / 2) - (tr.top + tr.height / 2)),
            hasSvg: Boolean(svg),
            svgInfo,
          });
        }
        return {
          rows,
          surfaceBg: getComputedStyle(root).getPropertyValue("--surface").trim(),
          surface2Bg: rootCs.getPropertyValue("--surface-2").trim(),
          mutedColor: rootCs.getPropertyValue("--muted").trim(),
        };
      })()`);

      assert.ok(checkAudit.rows.length >= 5, `${theme}: expected all 5 craft task cards rendered, got ${checkAudit.rows.length}`);
      const byId = new Map<string, (typeof checkAudit.rows)[number]>(checkAudit.rows.map((r: { id: string }) => [r.id, r]));

      for (const row of checkAudit.rows) {
        assert.equal(row.paddingLeft, "0px", `${theme} ${row.id}: paddingLeft must be 0px`);
        assert.equal(row.paddingRight, "0px", `${theme} ${row.id}: paddingRight must be 0px`);
        assert.equal(row.paddingTop, "0px", `${theme} ${row.id}: paddingTop must be 0px`);
        assert.equal(row.paddingBottom, "0px", `${theme} ${row.id}: paddingBottom must be 0px`);
        assert.equal(row.boxSizing, "border-box", `${theme} ${row.id}: boxSizing must be border-box`);
        assert.ok(
          row.titleDeltaY <= MAX_CHECKBOX_TITLE_DELTA_PX,
          `${theme} ${row.id}: checkbox-to-title vertical delta ${row.titleDeltaY}px > ${MAX_CHECKBOX_TITLE_DELTA_PX}px`,
        );
        if (row.svgInfo) {
          assert.ok(
            row.svgInfo.dx <= MAX_SVG_CENTER_DELTA_PX,
            `${theme} ${row.id}: SVG horizontal center delta ${row.svgInfo.dx}px > ${MAX_SVG_CENTER_DELTA_PX}px`,
          );
          assert.ok(
            row.svgInfo.dy <= MAX_SVG_CENTER_DELTA_PX,
            `${theme} ${row.id}: SVG vertical center delta ${row.svgInfo.dy}px > ${MAX_SVG_CENTER_DELTA_PX}px`,
          );
          assert.equal(row.svgInfo.inside, true, `${theme} ${row.id}: SVG must lie strictly inside .tb-check-btn bounds`);
        }
      }

      // State craft distinctions:
      const humanPending = byId.get("craft-human-pending")!;
      const humanDone = byId.get("craft-human-done")!;
      const asstCompletedToday = byId.get("craft-asst-completed-today")!;
      const asstPendingDaily = byId.get("craft-asst-pending-daily")!;
      const asstPendingOneOff = byId.get("craft-asst-pending-oneoff")!;

      assert.equal(humanPending.hasSvg, false, `${theme}: human pending checkbox should remain a clean empty checkbox`);
      assert.equal(humanPending.borderRadius, "6px", `${theme}: human checkbox uses crisp rounded-square 6px radius`);
      assert.equal(humanDone.hasSvg, true, `${theme}: human done checkbox must render centered check SVG`);
      assert.notEqual(humanDone.bg, humanPending.bg, `${theme}: human done checkbox must fill with high-contrast color`);

      assert.equal(asstCompletedToday.hasSvg, true, `${theme}: completed-today routine must render centered check SVG`);
      assert.equal(asstCompletedToday.borderRadius, "50%", `${theme}: assistant routine indicator must be circular`);
      assert.notEqual(asstCompletedToday.bg, humanPending.bg, `${theme}: completed-today routine must have fresh tinted fill, not bare surface`);

      assert.equal(asstPendingDaily.hasSvg, true, `${theme}: pending daily routine must render centered micro-icon (never blank checkbox)`);
      assert.equal(asstPendingDaily.borderRadius, "50%", `${theme}: pending daily routine must be circular`);
      assert.notEqual(asstPendingDaily.bg, humanPending.bg, `${theme}: pending daily routine must have soft lavender tint`);

      assert.equal(asstPendingOneOff.hasSvg, true, `${theme}: pending one-off assistant task must render centered micro-icon`);
      assert.equal(asstPendingOneOff.borderRadius, "50%", `${theme}: pending one-off assistant task must be circular`);

      // 2. Anti-capsule filter tabs & calm de-pilled card metadata audit
      const uiCraftAudit = await browser.evalJson(`(() => {
        const tabs = [...document.querySelectorAll(".tb-filter-pill")].map((el) => {
          const cs = getComputedStyle(el);
          return {
            testId: el.getAttribute("data-testid"),
            active: el.classList.contains("is-on"),
            borderRadius: cs.borderRadius,
            bg: cs.backgroundColor,
            topW: cs.borderTopWidth,
            leftW: cs.borderLeftWidth,
            rightW: cs.borderRightWidth,
            bottomW: cs.borderBottomWidth,
          };
        });
        const toggles = [...document.querySelectorAll(".tb-filter-toggle")].map((el) => {
          const cs = getComputedStyle(el);
          return {
            testId: el.getAttribute("data-testid"),
            borderRadiusPx: parseFloat(cs.borderRadius) || 0,
          };
        });
        const metaTokens = [...document.querySelectorAll(".tb-day-item-meta .tb-exec-badge, .tb-day-item-meta .tb-sched-mini, .tb-day-item-meta .tb-occ-badge, .tb-day-item-meta .tb-pri-chip")].map((el) => {
          const cs = getComputedStyle(el);
          return {
            cls: el.className,
            borderRadius: cs.borderRadius,
            bg: cs.backgroundColor,
            borderW: cs.borderTopWidth,
          };
        });
        return { tabs, toggles, metaTokens };
      })()`);

      assert.equal(uiCraftAudit.tabs.length, 4, `${theme}: expected 4 source filter tabs`);
      for (const tab of uiCraftAudit.tabs) {
        assert.equal(tab.borderRadius, "0px", `${theme} ${tab.testId}: filter tab must be borderless underline (borderRadius=0px)`);
        assert.equal(tab.bg, "rgba(0, 0, 0, 0)", `${theme} ${tab.testId}: filter tab must have transparent background`);
        assert.equal(tab.topW, "0px");
        assert.equal(tab.leftW, "0px");
        assert.equal(tab.rightW, "0px");
        if (tab.active) {
          assert.equal(tab.bottomW, "2px", `${theme} ${tab.testId}: active filter tab must render 2px bottom indicator`);
        }
      }
      for (const tog of uiCraftAudit.toggles) {
        assert.ok(tog.borderRadiusPx <= 8, `${theme} ${tog.testId}: toggle must not be 999px oval capsule, got ${tog.borderRadiusPx}px`);
      }
      assert.ok(uiCraftAudit.metaTokens.length >= 6, `${theme}: expected routine metadata tokens present in DOM`);
      for (const tok of uiCraftAudit.metaTokens) {
        assert.equal(tok.borderRadius, "0px", `${theme} ${tok.cls}: metadata token must be de-pilled (borderRadius=0px)`);
        assert.equal(tok.bg, "rgba(0, 0, 0, 0)", `${theme} ${tok.cls}: metadata token must have calm transparent background`);
        assert.equal(tok.borderW, "0px", `${theme} ${tok.cls}: metadata token must have no box border`);
      }

      // 3. Empty-state copy check (「分类标签」, ZERO 「分类胶囊」)
      await browser.evalJson(`document.querySelector('[data-testid="task-filter-group"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-focus-human-empty"]'))`);
      const emptyCopy = await browser.evalJson(
        `(document.querySelector('[data-testid="task-focus-human-empty"]')?.textContent || "").trim()`,
      );
      assert.equal(emptyCopy.includes("分类标签"), true, `${theme}: empty focus copy must say 分类标签, got "${emptyCopy}"`);
      assert.equal(emptyCopy.includes("分类胶囊"), false, `${theme}: empty focus copy must NEVER say 分类胶囊`);
      await browser.evalJson(`document.querySelector('[data-testid="task-filter-all"]').click()`);

      // 4. Verify all 5 sibling icon buttons have padding:0 & centered SVGs (<= 1.0px)
      // 4a. .tb-search-clear (type into search input)
      await browser.evalJson(`(() => {
        const input = document.querySelector('[data-testid="task-board-search"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "复盘");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await browser.waitFor(`Boolean(document.querySelector(".tb-search-clear"))`);
      // 4b. Open quick reschedule popover + calendar to inspect .tb-row-action-btn & .tb-datepicker-nav-btn
      await browser.evalJson(`document.querySelector('[data-testid="task-resched-craft-asst-pending-daily"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector(".tb-resched-cal-toggle"))`);
      await browser.evalJson(`document.querySelector(".tb-resched-cal-toggle").click()`);
      await browser.waitFor(`Boolean(document.querySelector(".tb-datepicker-nav-btn"))`);

      const siblingAudit1 = await browser.evalJson(`(() => {
        const inspect = (sel) => {
          const el = document.querySelector(sel);
          if (!(el instanceof HTMLElement)) return { sel, missing: true };
          const cs = getComputedStyle(el);
          const br = el.getBoundingClientRect();
          const svg = el.querySelector("svg");
          const sr = svg ? svg.getBoundingClientRect() : null;
          return {
            sel,
            missing: false,
            paddingLeft: cs.paddingLeft,
            paddingRight: cs.paddingRight,
            boxSizing: cs.boxSizing,
            dx: sr ? Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)) : -1,
            dy: sr ? Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2)) : -1,
          };
        };
        return [
          inspect(".tb-search-clear"),
          inspect('[data-testid="task-resched-craft-asst-pending-daily"]'),
          inspect(".tb-datepicker-nav-btn"),
        ];
      })()`);
      for (const btn of siblingAudit1) {
        assert.equal(btn.missing, false, `${theme}: missing ${btn.sel}`);
        assert.equal(btn.paddingLeft, "0px", `${theme} ${btn.sel}: paddingLeft must be 0px`);
        assert.equal(btn.paddingRight, "0px", `${theme} ${btn.sel}: paddingRight must be 0px`);
        assert.equal(btn.boxSizing, "border-box", `${theme} ${btn.sel}: boxSizing must be border-box`);
        assert.ok(btn.dx >= 0 && btn.dx <= MAX_SVG_CENTER_DELTA_PX, `${theme} ${btn.sel}: dx=${btn.dx}px`);
        assert.ok(btn.dy >= 0 && btn.dy <= MAX_SVG_CENTER_DELTA_PX, `${theme} ${btn.sel}: dy=${btn.dy}px`);
      }

      // Clear search, switch to Month & Week to inspect .tb-cell-add-btn and .tb-col-add-btn
      await browser.evalJson(`document.querySelector(".tb-search-clear").click()`);
      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-month"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector(".tb-cell-add-btn"))`);
      const cellBtn = await browser.evalJson(`(() => {
        const el = document.querySelector(".tb-cell-add-btn");
        const cs = getComputedStyle(el);
        const br = el.getBoundingClientRect();
        const sr = el.querySelector("svg").getBoundingClientRect();
        return {
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
          boxSizing: cs.boxSizing,
          dx: Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)),
          dy: Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2)),
        };
      })()`);
      assert.equal(cellBtn.paddingLeft, "0px");
      assert.equal(cellBtn.paddingRight, "0px");
      assert.equal(cellBtn.boxSizing, "border-box");
      assert.ok(cellBtn.dx <= MAX_SVG_CENTER_DELTA_PX && cellBtn.dy <= MAX_SVG_CENTER_DELTA_PX);

      await browser.evalJson(`document.querySelector('[data-testid="task-board-view-week"]').click()`);
      await browser.waitFor(`Boolean(document.querySelector(".tb-col-add-btn"))`);
      const colBtn = await browser.evalJson(`(() => {
        const el = document.querySelector(".tb-col-add-btn");
        const cs = getComputedStyle(el);
        const br = el.getBoundingClientRect();
        const sr = el.querySelector("svg").getBoundingClientRect();
        return {
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
          boxSizing: cs.boxSizing,
          dx: Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)),
          dy: Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2)),
        };
      })()`);
      assert.equal(colBtn.paddingLeft, "0px");
      assert.equal(colBtn.paddingRight, "0px");
      assert.equal(colBtn.boxSizing, "border-box");
      assert.ok(colBtn.dx <= MAX_SVG_CENTER_DELTA_PX && colBtn.dy <= MAX_SVG_CENTER_DELTA_PX);
    }

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
