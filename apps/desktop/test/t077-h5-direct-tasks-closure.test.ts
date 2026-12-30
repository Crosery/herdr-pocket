/**
 * T-33 Real-Browser + Isolated-Relay E2E & Unit Regression Suite:
 * Default non-experimental H5 zero-LLM direct Tasks closure.
 *
 * Verifies:
 *  - 390x844 Dark (iPhone UA): quick-add task -> full page reload -> unsent draft preserved ->
 *    single-tap "任务" entry -> 0 LLM calls -> human ("我来做") vs assistant ("助理定时")
 *    separation -> day switching (prev/next/today) -> real todo <-> done persistence ->
 *    HTTP 500 write failure rollback + honest alert -> 1-click return keeping unsent draft.
 *  - 320x680 Light: zero clipping & zero elementFromPoint occlusion across header & tasks UI.
 *  - 1440x900 Light Desktop: zero mobile button intrusion & zero TaskBoardView regression.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import {
  WORKSPACE_PATH,
  createDemoWorkspace,
  type WorkspaceTask,
  type WorkspaceWrite,
} from "@herdr-pocket/protocol";
import { addDaysToDateKey, formatDateKey } from "../src/lib/taskBoardStore.ts";
import { isZeroLlmQuickTaskInput } from "../src/lib/quickTaskCommand.ts";
import { isRoutineTask } from "../src/components/taskboard/taskCalendarFilter.ts";
import {
  computeMsUntilNextLocalMidnight,
  formatMobileTaskDayHeading,
  reconcileMobileTasksCalendarDay,
} from "../src/mobile/mobileTasksCalendar.ts";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");
const SCREENSHOT_DIR = path.join(tmpdir(), "t077-h5-tasks-qa");

interface RelayHarness {
  baseUrl: string;
  token: string;
  deviceId: string;
  getLlmCalls(): number;
  getTaskByTitle(title: string): WorkspaceTask | undefined;
  setFailNextWrite(fail: boolean): void;
  setFailReads(fail: boolean): void;
  close(): Promise<void>;
}

async function startIsolatedTaskRelay(): Promise<RelayHarness> {
  const token = `tok-${randomUUID()}`;
  const deviceId = `dev-${randomUUID()}`;
  const today = formatDateKey();
  const tomorrow = addDaysToDateKey(today, 1);
  const now = Date.now();
  const ws = createDemoWorkspace();

  // Seed one assistant routine task today and one human task tomorrow on the Relay.
  const seedTasks: WorkspaceTask[] = [
    {
      id: "seed-assistant-routine",
      title: "每日晨报巡检",
      dateKey: today,
      scheduledTime: "09:30",
      triggerAssistant: true,
      executor: "assistant",
      status: "todo",
      priority: "p1",
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      createdAt: now - 30_000,
      updatedAt: now - 30_000,
    },
    {
      id: "seed-tomorrow-human",
      title: "核对明天库存",
      dateKey: tomorrow,
      executor: "human",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: now - 20_000,
      updatedAt: now - 20_000,
    },
  ];
  for (const task of seedTasks) {
    ws.write({ kind: "task", id: task.id, base: 0, mutation: `seed-${task.id}`, value: task });
  }

  let llmCalls = 0;
  let failNextWrite = false;
  let failReads = false;

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("access-control-allow-origin", req.headers.origin || "*");
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("access-control-allow-headers", "authorization,content-type");
    res.setHeader("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    if (reqUrl.pathname === WORKSPACE_PATH) {
      if (req.method === "GET") {
        if (failReads) {
          json(500, { error: { code: "internal", message: "模拟同步接口暂不可用" } });
          return;
        }
        const after = Number(reqUrl.searchParams.get("after") ?? 0);
        json(200, ws.read(Number.isFinite(after) ? after : 0));
        return;
      }
      if (req.method === "POST") {
        if (failNextWrite) {
          failNextWrite = false;
          json(500, { error: { code: "internal", message: "模拟后端写入异常" } });
          return;
        }
        const raw = await readBody(req);
        const change = JSON.parse(raw) as WorkspaceWrite;
        const receipt = ws.write(change);
        json(200, receipt);
        return;
      }
    }

    if (
      (reqUrl.pathname.includes("/v1/assistant/messages") || reqUrl.pathname.includes("/v1/assistant/chat")) &&
      req.method === "POST"
    ) {
      llmCalls += 1;
      json(200, { ok: true, item: { id: randomUUID(), role: "user", text: "", ts: Date.now() } });
      return;
    }

    if (reqUrl.pathname === "/v1/assistant/config") {
      json(200, {
        rev: 1,
        name: "小羊",
        firstConversation: "established",
        executionMode: "model",
        onboardingCompleted: true,
        edited: false,
        voice: { provider: "off", url: "", model: "", voice: "", hasKey: false },
        providers: [
          {
            id: "fixture-provider",
            label: "Fixture",
            protocol: "openai",
            baseUrl: "https://api.pocket.example.com/v1",
            key: { set: true, from: "phone" },
            from: "phone",
          },
        ],
        models: [{ provider: "fixture-provider", model: "fixture" }],
      });
      return;
    }

    if (reqUrl.pathname === "/v1/assistant/memories") {
      json(200, { nodes: [], links: [], total: 0 });
      return;
    }
    if (reqUrl.pathname === "/v1/assistant/memory-stats") {
      json(200, { total: 0, active: 0, recalled: 0, useful: 0 });
      return;
    }

    json(200, { ok: true, items: [], prompts: [], rooms: [], bots: [], events: [] });
  });

  const port = await reserveLoopbackPort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    deviceId,
    getLlmCalls: () => llmCalls,
    getTaskByTitle: (title: string) => {
      const page = ws.read(0);
      for (let i = page.rows.length - 1; i >= 0; i -= 1) {
        const row = page.rows[i]!;
        if (row.kind === "task" && row.value && row.value.title === title) return row.value;
      }
      return undefined;
    },
    setFailNextWrite: (fail: boolean) => {
      failNextWrite = fail;
    },
    setFailReads: (fail: boolean) => {
      failReads = fail;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function buildHarnessEntry(relayUrl: string, token: string, deviceId: string): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import * as Tooltip from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/assistant-call.css";
import "/src/styles/models.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-compact-header.css";
import "/src/styles/mobile-tasks.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell, type MobileTabId } from "/src/mobile/MobileAppShell.tsx";
import { AssistantView } from "/src/views/AssistantView.tsx";
import { TaskBoardView } from "/src/views/TaskBoardView.tsx";
import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
import { startRelayLink } from "/src/lib/relay.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { syncTaskBoard, taskBoardStore } from "/src/lib/taskBoardStore.ts";

// Keep WS inert while letting real HTTP REST talk to the isolated Relay server.
window.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
};

const params = new URLSearchParams(location.search);
const mode = params.get("mode") || "h5";
const theme = params.get("theme") === "light" ? "light" : "dark";
const modelReady = params.get("ready") !== "0";
document.documentElement.dataset.theme = theme;

const RELAY_URL = ${JSON.stringify(relayUrl)};
const RELAY_TOKEN = ${JSON.stringify(token)};
const DEVICE_ID = ${JSON.stringify(deviceId)};

settingsStore.set((prev) => ({
  ...prev,
  server: RELAY_URL,
  deviceId: DEVICE_ID,
  mobileUiV3: false,
  theme,
  textScale: 1,
  notifications: false,
}));
startRelayLink(RELAY_URL, RELAY_TOKEN);
liveStore.set((prev) => ({ ...prev, link: "online", devices: {}, agents: {} }));
assistantStore.set((prev) => ({ ...prev, loaded: true, ready: modelReady, items: [], model: modelReady ? "fixture-provider/fixture" : null }));
assistantConfigStore.set((prev) => ({
  ...prev,
  loaded: true,
  config: {
    rev: 1,
    name: "小羊",
    firstConversation: "established",
    executionMode: "model",
    onboardingCompleted: true,
    edited: false,
    voice: { provider: "off", url: "", model: "", voice: "", hasKey: false },
    providers: modelReady ? [{ id: "fixture-provider", label: "Fixture", protocol: "openai", baseUrl: "https://api.pocket.example.com/v1", key: { set: true, from: "phone" }, from: "phone" }] : [],
    models: modelReady ? [{ provider: "fixture-provider", model: "fixture" }] : [],
  },
}));
void syncTaskBoard();

function H5Harness() {
  const [tab, setTab] = useState<MobileTabId>("assistant");
  const [selectedAgentKey, setSelectedAgentKey] = useState<string | null>(null);
  return (
    <Tooltip.Provider>
      <ToastProvider>
        <MobileAppShell
          tab={tab}
          onTab={setTab}
          selectedAgentKey={selectedAgentKey}
          onSelectAgent={setSelectedAgentKey}
          workbenchAgent={null}
          onOpenWorkbench={() => {}}
          onPairPhone={() => {}}
          onConnectRelay={() => {}}
          banner={null}
          overlays={null}
          fontSize="14px"
        />
      </ToastProvider>
    </Tooltip.Provider>
  );
}

function DesktopHarness() {
  return (
    <Tooltip.Provider>
      <ToastProvider>
        <div style={{ display: "grid", gridTemplateColumns: "460px minmax(0, 1fr)", height: "100vh", overflow: "hidden" }}>
          <div style={{ borderRight: "1px solid var(--divider)", minHeight: 0, display: "flex", flexDirection: "column" }}>
            <AssistantView onOpenAgent={() => {}} fullStage />
          </div>
          <div style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
            <TaskBoardView />
          </div>
        </div>
      </ToastProvider>
    </Tooltip.Provider>
  );
}

createRoot(document.getElementById("root")!).render(mode === "desktop" ? <DesktopHarness /> : <H5Harness />);

(window as Record<string, unknown>).__t33Ready = true;
(window as Record<string, unknown>).__t33Tasks = () => taskBoardStore.get().tasks;
`;
}

async function saveScreenshot(page: Awaited<ReturnType<typeof launchRenderer>>, fileName: string): Promise<string> {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const shot = (await page.send("Page.captureScreenshot", { format: "png" })) as { data: string };
  const dest = path.join(SCREENSHOT_DIR, fileName);
  writeFileSync(dest, Buffer.from(shot.data, "base64"));
  return dest;
}

const AUDIT_VISIBLE_CONTROLS_EXPR = `(function(rootSelector) {
  const root = document.querySelector(rootSelector);
  if (!root) return { found: false, count: 0, clipped: [], occluded: [] };
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const controls = Array.from(root.querySelectorAll('button, [role="checkbox"], [role="tab"]'))
    .filter((el) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  const clipped = [];
  const occluded = [];
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    const label = el.getAttribute("data-testid") || el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 24);
    if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
      clipped.push({ label, left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw, vh });
      continue;
    }
    const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
    const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || (!el.contains(hit) && !hit.contains(el))) {
      occluded.push({ label, hitTag: hit?.tagName || null, hitClass: hit?.className || null });
    }
  }
  return { found: true, count: controls.length, clipped, occluded };
})`;

describe("T-33 H5 Direct Tasks Closure", () => {
  test("formats mobile day headings and cleanly separates human vs assistant tasks", () => {
    const today = "2026-12-30";
    assert.equal(formatMobileTaskDayHeading("2026-12-30", today), "今天 · 12/30");
    assert.equal(formatMobileTaskDayHeading("2026-12-29", today), "昨天 · 12/29");
    assert.equal(formatMobileTaskDayHeading("2026-12-31", today), "明天 · 12/31");
    assert.equal(formatMobileTaskDayHeading("backlog", today), "待排期");

    assert.equal(
      isRoutineTask({ title: "整理门店复盘", source: "assistant", sourceRef: "小羊助理" }),
      false,
    );
    assert.equal(
      isRoutineTask({
        title: "每日晨报巡检",
        executor: "assistant",
        scheduledTime: "09:30",
        triggerAssistant: true,
        source: "assistant",
      }),
      true,
    );

    // Midnight & New Year rollover: followToday tracks new local day; manual date stays unhijacked.
    const followDec30 = { todayKey: "2026-12-30", dayKey: "2026-12-30", followToday: true };
    const dec31 = reconcileMobileTasksCalendarDay(followDec30, "2026-12-31");
    assert.deepEqual(dec31, { todayKey: "2026-12-31", dayKey: "2026-12-31", followToday: true });
    const jan1 = reconcileMobileTasksCalendarDay(dec31, "2027-01-01");
    assert.deepEqual(jan1, { todayKey: "2027-01-01", dayKey: "2027-01-01", followToday: true });

    const browsingPast = { todayKey: "2026-12-31", dayKey: "2026-12-30", followToday: false };
    const afterNewYear = reconcileMobileTasksCalendarDay(browsingPast, "2027-01-01");
    assert.deepEqual(afterNewYear, { todayKey: "2027-01-01", dayKey: "2026-12-30", followToday: false });

    const ms = computeMsUntilNextLocalMidnight(new Date(2026, 11, 31, 23, 59, 50, 0));
    assert.ok(ms >= 9_500 && ms <= 10_500, `expected ~10s until local midnight, got ${ms}`);

    assert.equal(isZeroLlmQuickTaskInput("/task 明天 核对发布验收清单 P0", false), true);
    assert.equal(isZeroLlmQuickTaskInput("记明天任务：核对电费", false), true);
    assert.equal(isZeroLlmQuickTaskInput("/task 2027-02-30 坏日期", false), true);
    assert.equal(isZeroLlmQuickTaskInput("/task 明天 核对", true), false, "image attachment must not bypass model readiness");
    assert.equal(isZeroLlmQuickTaskInput("你好，今天天气怎么样", false), false, "ordinary chat must stay gated");
    assert.equal(isZeroLlmQuickTaskInput("   ", false), false);
  });

  test("real Chrome E2E: 390x844 dark + 320x680 light direct zero-LLM tasks closure & 1440x900 desktop non-regression", async (t) => {
    const chrome = findHeadlessChromeBinary();
    if (!chrome) {
      assert.ok(!process.env.CI, "desktop CI must have Chromium available");
      t.skip("Chromium unavailable");
      return;
    }

    const relay = await startIsolatedTaskRelay();
    const port = await reserveLoopbackPort();
    const cacheDir = mkdtempSync(path.join(tmpdir(), "t33-vite-"));
    const harnessTsx = buildHarnessEntry(relay.baseUrl, relay.token, relay.deviceId);
    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      define: { __POCKET_TARGET__: JSON.stringify("web"), __APP_VERSION__: JSON.stringify("test") },
      resolve: {
        alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") },
      },
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
      optimizeDeps: { include: ["react-dom/client"] },
      plugins: [
        {
          name: "t33-h5-tasks-harness",
          enforce: "pre",
          resolveId(source) {
            if (source === "/__t33_harness__.tsx") return source;
          },
          load(id) {
            if (id === "/__t33_harness__.tsx") return harnessTsx;
          },
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
              if (pathname !== "/") return next();
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__t33_harness__.tsx"></script></body></html>',
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    t.after(async () => {
      await vite.close();
      await relay.close();
      rmSync(cacheDir, { recursive: true, force: true });
    });

    const page = await launchRenderer(chrome);
    t.after(async () => {
      await page.close();
    });

    const origin = `http://127.0.0.1:${port}`;
    const waitForAcrossNavigation = async (predicateJs: string, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if (await page.evalJson(`Boolean(${predicateJs})`)) return;
        } catch {
          // Ignore transient "Execution context was destroyed" while navigation commits.
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting after navigation for: ${predicateJs}`);
    };
    const reloadAndWait = async (readyExpr: string) => {
      await page.evalJson(`window.__t33PreReload = true`);
      await page.send("Page.reload", { ignoreCache: true });
      await waitForAcrossNavigation(`!window.__t33PreReload && (${readyExpr})`);
    };
    const navigateAndWait = async (url: string, readyExpr: string) => {
      try {
        await page.evalJson(`window.__t33PreNav = true`);
      } catch {
        // Initial about:blank may not have a script context yet.
      }
      await page.send("Page.navigate", { url });
      await waitForAcrossNavigation(`!window.__t33PreNav && (${readyExpr})`);
    };
    const typeComposer = async (text: string) => {
      await page.waitFor("!!document.querySelector('textarea')");
      await page.evalJson(`(function(v){
        const el = document.querySelector('textarea');
        if (!el) throw new Error('missing composer textarea');
        el.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })(${JSON.stringify(text)})`);
    };
    const clickTestId = async (testId: string) => {
      const ok = await page.evalJson(`(function(id){
        const el = document.querySelector('[data-testid="' + id + '"]');
        if (!el) return false;
        el.scrollIntoView({ block: 'nearest' });
        el.click();
        return true;
      })(${JSON.stringify(testId)})`);
      assert.equal(ok, true, `expected clickable element [data-testid="${testId}"]`);
    };

    // --- Scenario A: 390x844 Dark (iPhone UA) ---
    await page.send("Emulation.setUserAgentOverride", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    await page.setViewport(390, 844);
    await page.send("Page.navigate", { url: `${origin}/?mode=h5&theme=dark` });
    await page.waitFor("window.__t33Ready === true && !!document.querySelector('[data-testid=\"mobile-open-tasks-btn\"]') && !!document.querySelector('textarea')");

    // 1. Capture a quick task via "记任务" (0 LLM calls).
    await typeComposer("整理门店复盘 P0");
    await clickTestId("assistant-quick-task-btn");
    await page.waitFor(`window.__t33Tasks().some(t => t.title === "整理门店复盘")`);
    // Wait until Relay HTTP POST finishes persisting the new task.
    const deadline = Date.now() + 8_000;
    while (!relay.getTaskByTitle("整理门店复盘") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const createdOnRelay = relay.getTaskByTitle("整理门店复盘");
    assert.ok(createdOnRelay, "quick task must persist to Relay workspace");
    assert.equal(createdOnRelay.priority, "p0");
    assert.equal(relay.getLlmCalls(), 0);

    // 2. Full page reload (and clear local task board cache to prove true server sync on reload).
    await page.evalJson(`(function(){
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith("herdr-pocket-task-board-v1")) localStorage.removeItem(k);
      }
    })()`);
    await reloadAndWait("window.__t33Ready === true && !!document.querySelector('[data-testid=\"mobile-open-tasks-btn\"]') && !!document.querySelector('textarea')");

    // 3. Preserve an unsent draft in the composer & audit header at 390x844 Dark.
    const unsentDraft = "还没发出去的复盘补充草稿";
    await typeComposer(unsentDraft);
    const header390 = await page.evalJson(`${AUDIT_VISIBLE_CONTROLS_EXPR}(".assistant-pane-header")`);
    assert.equal(header390.found, true);
    assert.deepEqual(header390.clipped, [], `390x844 header clipped: ${JSON.stringify(header390)}`);
    assert.deepEqual(header390.occluded, [], `390x844 header occluded: ${JSON.stringify(header390)}`);
    await saveScreenshot(page, "390x844-dark-assistant.png");

    // 4. Open Tasks directly with 1 tap (0 LLM calls).
    await clickTestId("mobile-open-tasks-btn");
    await page.waitFor(
      `!!document.querySelector('[data-testid="mobile-tasks-pane"]') && !!document.querySelector('[data-testid="mobile-task-row-${createdOnRelay.id}"]')`,
    );
    assert.equal(relay.getLlmCalls(), 0, "opening Tasks must make 0 LLM calls");

    // 5. Verify clear human ("我来做") vs assistant ("助理定时") separation & zero clip/occlusion.
    const sections = await page.evalJson(`({
      humanText: document.querySelector('[data-testid="mobile-tasks-section-human"]')?.textContent || "",
      assistantText: document.querySelector('[data-testid="mobile-tasks-section-assistant"]')?.textContent || "",
      dayLabel: document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || "",
    })`);
    assert.match(sections.humanText, /整理门店复盘/);
    assert.doesNotMatch(sections.humanText, /每日晨报巡检/);
    assert.match(sections.assistantText, /每日晨报巡检/);
    assert.doesNotMatch(sections.assistantText, /整理门店复盘/);
    assert.match(sections.dayLabel, /^今天/);

    const tasks390 = await page.evalJson(`${AUDIT_VISIBLE_CONTROLS_EXPR}('[data-testid="mobile-tasks-pane"]')`);
    assert.equal(tasks390.found, true);
    assert.deepEqual(tasks390.clipped, [], `390x844 tasks clipped: ${JSON.stringify(tasks390)}`);
    assert.deepEqual(tasks390.occluded, [], `390x844 tasks occluded: ${JSON.stringify(tasks390)}`);
    await saveScreenshot(page, "390x844-dark-tasks.png");

    // 6. Filter capsules: "我来做" vs "助理定时" vs "全部".
    await clickTestId("mobile-tasks-filter-human");
    assert.equal(await page.evalJson(`!!document.querySelector('[data-testid="mobile-tasks-section-assistant"]')`), false);
    assert.equal(await page.evalJson(`!!document.querySelector('[data-testid="mobile-tasks-section-human"]')`), true);
    await clickTestId("mobile-tasks-filter-assistant");
    assert.equal(await page.evalJson(`!!document.querySelector('[data-testid="mobile-tasks-section-human"]')`), false);
    assert.equal(await page.evalJson(`!!document.querySelector('[data-testid="mobile-tasks-section-assistant"]')`), true);
    await clickTestId("mobile-tasks-filter-all");

    // 7. Day switching: next day (tomorrow task) -> prev day (today) -> prev day (yesterday) ->回今天.
    await clickTestId("mobile-tasks-next-day");
    await page.waitFor(`(document.querySelector('[data-testid="mobile-tasks-pane"]')?.textContent || "").includes("核对明天库存")`);
    assert.match(await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || ""`), /^明天/);
    await clickTestId("mobile-tasks-prev-day");
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-task-row-${createdOnRelay.id}"]')`);
    await clickTestId("mobile-tasks-prev-day");
    assert.match(await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || ""`), /^昨天/);
    await clickTestId("mobile-tasks-today-btn");
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-task-row-${createdOnRelay.id}"]')`);

    // 8. Real checkbox toggle: todo -> done, then undo/reopen: done -> todo.
    const toggleId = `mobile-task-toggle-${createdOnRelay.id}`;
    const checkboxCheckedExpr = `document.querySelector('[data-testid="${toggleId}"] [role="checkbox"]')?.getAttribute("aria-checked")`;
    assert.equal(await page.evalJson(checkboxCheckedExpr), "false");

    await clickTestId(toggleId);
    await page.waitFor(`${checkboxCheckedExpr} === "true" && !document.querySelector('[data-testid="${toggleId}"] [role="checkbox"]')?.disabled`);
    assert.equal(relay.getTaskByTitle("整理门店复盘")?.status, "done");

    await clickTestId(toggleId);
    await page.waitFor(`${checkboxCheckedExpr} === "false" && !document.querySelector('[data-testid="${toggleId}"] [role="checkbox"]')?.disabled`);
    assert.equal(relay.getTaskByTitle("整理门店复盘")?.status, "todo");

    // 9. Fail-closed rollback on backend HTTP 500 write failure (NEVER fake success!).
    relay.setFailNextWrite(true);
    await clickTestId(toggleId);
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-tasks-error"]')`);
    assert.equal(await page.evalJson(checkboxCheckedExpr), "false", "failed write must roll back checkbox immediately");
    assert.equal(relay.getTaskByTitle("整理门店复盘")?.status, "todo");
    const errText = await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-error"]')?.textContent || ""`);
    assert.match(errText, /更新任务状态失败/);

    // 10. Virtual-clock midnight + New Year rollover inside real Chrome:
    //     follow-today advances on focus wake without freezing yesterday, manual browse stays unhijacked,
    //     clicking "回今天" jumps to new local day, and unsent assistant draft remains preserved on return.
    await page.evalJson(`(function(){
      const RealDate = window.Date;
      let offsetMs = 0;
      class ShiftedDate extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(RealDate.now() + offsetMs);
          else super(...args);
        }
        static now() { return RealDate.now() + offsetMs; }
      }
      window.__shiftClockDays = (days) => { offsetMs += days * 86_400_000; };
      window.Date = ShiftedDate;
    })()`);
    const tomorrowFormatted = formatMobileTaskDayHeading(addDaysToDateKey(formatDateKey(), 1), addDaysToDateKey(formatDateKey(), 1));
    await page.evalJson(`(function(){
      window.__shiftClockDays(1);
      window.dispatchEvent(new Event("focus"));
    })()`);
    await page.waitFor(`(document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || "") === ${JSON.stringify(tomorrowFormatted)}`);
    // When user manually browses previous day and another day rolls over, viewed day is NOT hijacked,
    // while clicking "回今天" jumps cleanly to the brand-new local today.
    await clickTestId("mobile-tasks-prev-day");
    const manualLabelBeforeRollover = await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || ""`);
    assert.match(manualLabelBeforeRollover, /^昨天/);
    await page.evalJson(`(function(){
      window.__shiftClockDays(1);
      window.dispatchEvent(new Event("focus"));
    })()`);
    const manualLabelAfterRollover = await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || ""`);
    assert.ok(!manualLabelAfterRollover.startsWith("今天"), `manual day must not be hijacked to today, got ${manualLabelAfterRollover}`);
    const dayAfterTomorrowHeading = formatMobileTaskDayHeading(addDaysToDateKey(formatDateKey(), 2), addDaysToDateKey(formatDateKey(), 2));
    await clickTestId("mobile-tasks-today-btn");
    await page.waitFor(`(document.querySelector('[data-testid="mobile-tasks-day-label"]')?.textContent || "") === ${JSON.stringify(dayAfterTomorrowHeading)}`);

    // 11. 1-click return preserves unsent assistant draft & keeps "看看待办" suggestion intact.
    await clickTestId("mobile-tasks-back-btn");
    await page.waitFor(`!document.querySelector('[data-testid="mobile-tasks-pane"]') && !!document.querySelector('textarea')`);
    const draftAfterReturn = await page.evalJson(`document.querySelector('textarea')?.value || ""`);
    assert.equal(draftAfterReturn, unsentDraft, "returning from Tasks must keep unsent assistant draft intact");
    assert.equal(
      await page.evalJson(`!!document.querySelector('[data-testid="assistant-start-suggestion-todos"]')`),
      true,
      "existing '看看待办' suggestion must remain available",
    );
    assert.equal(relay.getLlmCalls(), 0);

    // --- Scenario B: 320x680 Light ---
    await page.setViewport(320, 680);
    await navigateAndWait(
      `${origin}/?mode=h5&theme=light`,
      "window.__t33Ready === true && !!document.querySelector('[data-testid=\"mobile-open-tasks-btn\"]')",
    );
    const header320 = await page.evalJson(`${AUDIT_VISIBLE_CONTROLS_EXPR}(".assistant-pane-header")`);
    assert.equal(header320.found, true);
    assert.deepEqual(header320.clipped, [], `320x680 header clipped: ${JSON.stringify(header320)}`);
    assert.deepEqual(header320.occluded, [], `320x680 header occluded: ${JSON.stringify(header320)}`);
    await saveScreenshot(page, "320x680-light-assistant.png");

    await clickTestId("mobile-open-tasks-btn");
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-task-row-${createdOnRelay.id}"]')`);
    const tasks320 = await page.evalJson(`${AUDIT_VISIBLE_CONTROLS_EXPR}('[data-testid="mobile-tasks-pane"]')`);
    assert.equal(tasks320.found, true);
    assert.deepEqual(tasks320.clipped, [], `320x680 tasks clipped: ${JSON.stringify(tasks320)}`);
    assert.deepEqual(tasks320.occluded, [], `320x680 tasks occluded: ${JSON.stringify(tasks320)}`);
    await saveScreenshot(page, "320x680-light-tasks.png");

    // --- Scenario C: 1440x900 Light Desktop (zero regression) ---
    await page.send("Emulation.setUserAgentOverride", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    });
    await page.setViewport(1440, 900);
    await navigateAndWait(
      `${origin}/?mode=desktop&theme=light`,
      `window.__t33Ready === true && (document.body.textContent || "").includes("整理门店复盘")`,
    );
    assert.equal(
      await page.evalJson(`!!document.querySelector('[data-testid="mobile-open-tasks-btn"]')`),
      false,
      "desktop AssistantView must not render the mobile-only header tasks button",
    );
    assert.equal(
      await page.evalJson(`(document.body.textContent || "").includes("每日晨报巡检")`),
      true,
      "desktop TaskBoardView must still display synced tasks cleanly",
    );
    await saveScreenshot(page, "1440x900-light-desktop.png");

    // --- Scenario D: Zero-Model Ready=false H5 (`390x844` Dark) — Send ↑ & Enter work for `/task` & `记…任务：` while ordinary chat stays disabled ---
    await page.setViewport(390, 844);
    await navigateAndWait(
      `${origin}/?mode=h5&theme=dark&ready=0`,
      "window.__t33Ready === true && !!document.querySelector('textarea')",
    );

    const setComposerVal = async (val: string) => {
      await page.evalJson(`(function(){
        const ta = document.querySelector("textarea");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(val)});
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    };

    // 1. Ordinary chat with no model -> Send button MUST stay disabled & Enter triggers 0 writes/LLM
    await setComposerVal("你好，今天天气怎么样");
    await page.waitFor(`(document.querySelector("textarea")?.value || "") === "你好，今天天气怎么样"`);
    assert.equal(
      await page.evalJson(`Boolean(document.querySelector('[data-testid="assistant-send-btn"]')?.disabled)`),
      true,
      "ordinary chat must keep Send disabled when no model is configured",
    );

    // 2. Explicit `/task ...` with no model -> Send ↑ becomes enabled and saves directly to Relay (0 LLM calls)
    await setComposerVal("/task 明天 核对发布验收清单 P0");
    await page.waitFor(`document.querySelector('[data-testid="assistant-send-btn"]')?.disabled === false`);
    await clickTestId("assistant-send-btn");
    await page.waitFor(`(document.querySelector("textarea")?.value || "") === ""`);
    const slashSaved = relay.getTaskByTitle("核对发布验收清单");
    assert.ok(slashSaved && slashSaved.priority === "p0", "clicking Send ↑ on /task with ready=false must save task directly to Relay");

    // 3. Explicit Chinese `记明天任务：核对电费` + Enter -> saves directly to Relay (0 LLM calls)
    await setComposerVal("记明天任务：核对电费");
    await page.waitFor(`document.querySelector('[data-testid="assistant-send-btn"]')?.disabled === false`);
    await page.evalJson(`(function(){
      const ta = document.querySelector("textarea");
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    })()`);
    await page.waitFor(`(document.querySelector("textarea")?.value || "") === ""`);
    assert.ok(relay.getTaskByTitle("核对电费"), "pressing Enter on 记明天任务： with ready=false must save task directly to Relay");

    // 4. Invalid date `/task 2027-02-30 坏日期` -> Send enabled to show honest error & preserve draft (0 writes)
    await setComposerVal("/task 2027-02-30 坏日期");
    await page.waitFor(`document.querySelector('[data-testid="assistant-send-btn"]')?.disabled === false`);
    await clickTestId("assistant-send-btn");
    await page.waitFor(`(document.body.textContent || "").includes("日期无效")`);
    assert.equal(relay.getTaskByTitle("坏日期"), undefined, "invalid date must not write a task");
    assert.equal(
      await page.evalJson(`document.querySelector("textarea")?.value || ""`),
      "/task 2027-02-30 坏日期",
      "invalid date must preserve draft",
    );

    assert.equal(relay.getLlmCalls(), 0, "entire T-33 E2E journey must incur 0 LLM calls");
    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});
