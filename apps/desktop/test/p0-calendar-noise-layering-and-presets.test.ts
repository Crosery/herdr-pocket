/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite (Track 2):
 * 1. Pure unit verification of `taskCalendarFilter.ts` (classification partition, hideDone, P0-P1 focus,
 *    month-cell layering reserving 3 primary slots for user todos, dynamic semantic recurrence badges,
 *    0 raw `preset:*` leakage) + Desktop `applyAssistantOnboarding` local fallback writing `recurrence`.
 * 2. Real Headless Chrome acceptance against live Vite-served `TaskBoardView` preloaded with:
 *    - 30 mixed user & group-chat tasks (including 5 incomplete user todos on today)
 *    - 3 daily recurring preset routines (`preset:morning_briefing`, `preset:rss_source_digest`, `preset:daily_memory_digest`)
 *    - 10 completed tasks (on today & nearby dates)
 *    Verifies across Light & Dark themes and Wide (1440x900) & Narrow (1024x768) viewports:
 *    - Zero raw `preset:` strings anywhere in DOM text, `title`, or `aria-label`
 *    - Month cell 3 primary pill slots strictly occupied by user todos + compact `例行 3` badge
 *    - Side panel dedicated `助理每日例行` group displaying dynamic `每天 HH:MM · 自动执行`
 *    - Interactive filter switching (`全部` / `我的待办` / `助理例行` / `群聊提炼`), `隐藏已完成`, `P0-P1 聚焦`
 *    - TaskDetailDrawer displays humanized schedule badge with zero `preset:` leakage
 *    - Zero clipping, `elementFromPoint` zero occlusion, zero page/console errors
 *    - Isolated `os.tmpdir()` Vite `cacheDir` & Chrome `userDataDir`, `--mute-audio`, `closeAllConnections`,
 *      cross-platform `await exitPromise` + `rmSync(maxRetries: 15)` (0 ENOTEMPTY on consecutive runs).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  CALENDAR_CATEGORY_OPTIONS,
  DEFAULT_CALENDAR_FILTER_STATE,
  classifyTaskCategory,
  countCalendarCategories,
  countHiddenDoneTasks,
  filterCalendarTasks,
  formatTaskDetailSourceRef,
  formatTaskRecurrenceBadge,
  formatTaskSourceBadge,
  partitionDayTasksForLayering,
} from "../src/components/taskboard/taskCalendarFilter.ts";
import {
  addDaysToDateKey,
  createTaskCard,
  formatDateKey,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
} from "../src/lib/taskBoardStore.ts";
import { applyAssistantOnboarding, PRESET_AUTOMATIONS } from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 2_000;
const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;

const WIDE_VIEWPORT = { width: 1440, height: 900 } as const;
const MID_VIEWPORT = { width: 1370, height: 900 } as const;
const NARROW_VIEWPORT = { width: 1024, height: 768 } as const;
const FLOATING_PIP_WIDTH_PX = 352;
const FLOATING_PIP_RIGHT_PX = 12;
const FLOATING_PIP_TOP_PX = 38;
const FLOATING_PIP_HEIGHT_PX = 220;
const MIXED_USER_COUNT = 22;
const MIXED_GROUP_COUNT = 8;
const COMPLETED_COUNT = 10;
const DAILY_ROUTINE_COUNT = 3;
const MONTH_CELL_PRIMARY_SLOTS = 3;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

function buildRealisticCalendarDataset(todayKey: string, nowTs: number): TaskCard[] {
  const tasks: TaskCard[] = [];
  let seq = 1;

  // 3 daily preset routines on todayKey
  const presetSpecs = [
    { id: "morning_briefing", title: "每日早间待办与项目速览", time: "09:30", goal: "汇总今日待办与项目进展" },
    { id: "rss_source_digest", title: "订阅源与动态巡检", time: "14:00", goal: "巡检订阅源重要动态" },
    { id: "daily_memory_digest", title: "每日全盘复盘与记忆整理", time: "22:30", goal: "晚间复盘记忆与日程" },
  ] as const;
  for (const p of presetSpecs) {
    tasks.push({
      id: `preset-task-${p.id}`,
      title: p.title,
      goal: p.goal,
      dateKey: todayKey,
      scheduledTime: p.time,
      triggerAt: nowTs + seq * 3_600_000,
      triggerAssistant: true,
      recurrence: { kind: "daily", times: [p.time], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: `preset:${p.id}`,
      createdAt: nowTs - 600_000 + seq * 1_000,
      updatedAt: nowTs - 300_000 + seq * 1_000,
    });
    seq += 1;
  }

  // 22 active user core tasks ("我的待办"), with the first 5 on todayKey so month-cell 3-slot priority is exercised
  for (let i = 0; i < MIXED_USER_COUNT; i += 1) {
    const dayOffset = i < 5 ? 0 : (i % 6) + 1;
    const dk = addDaysToDateKey(todayKey, dayOffset);
    const priority = i % 5 === 0 ? "p0" : i % 2 === 0 ? "p1" : "p2";
    tasks.push({
      id: `user-todo-${i + 1}`,
      title: `核心开发任务 #${i + 1}`,
      goal: `完成核心交付模块 #${i + 1}`,
      dateKey: dk,
      ...(i < 3 ? { scheduledTime: `1${i}:00` } : {}),
      status: i === 0 ? "doing" : i === 1 ? "review" : "todo",
      priority,
      source: i % 4 === 0 ? "hrp" : i % 4 === 1 ? "upstream" : "manual",
      ...(i % 4 === 1 ? { sourceRef: `GitHub #${100 + i}` } : {}),
      createdAt: nowTs - 500_000 + i * 1_000,
      updatedAt: nowTs - 100_000 + i * 1_000,
    });
  }

  // 8 group-chat extracted tasks ("群聊提炼"), 2 on todayKey
  for (let i = 0; i < MIXED_GROUP_COUNT; i += 1) {
    const dk = addDaysToDateKey(todayKey, i < 2 ? 0 : (i % 4) + 1);
    tasks.push({
      id: `side-group-${i + 1}`,
      title: `群聊同步事项 #${i + 1}`,
      goal: `跟进飞书研发群讨论结论 #${i + 1}`,
      dateKey: dk,
      status: "todo",
      priority: i % 3 === 0 ? "p0" : "p1",
      source: "assistant",
      sourceRef: i % 2 === 0 ? "从助理" : `feishu:研发群-${i + 1}`,
      createdAt: nowTs - 400_000 + i * 1_000,
      updatedAt: nowTs - 90_000 + i * 1_000,
    });
  }

  // 10 completed tasks (4 on todayKey, 6 on adjacent days)
  for (let i = 0; i < COMPLETED_COUNT; i += 1) {
    const dk = addDaysToDateKey(todayKey, i < 4 ? 0 : -(i - 3));
    tasks.push({
      id: `done-task-${i + 1}`,
      title: `已完成历史事项 #${i + 1}`,
      dateKey: dk,
      scheduledTime: "08:00",
      status: "done",
      priority: i % 2 === 0 ? "p1" : "p2",
      source: "manual",
      createdAt: nowTs - 900_000 + i * 1_000,
      updatedAt: nowTs - 50_000 + i * 1_000,
    });
  }

  return tasks;
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  const pwRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private exitPromise: Promise<void>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string, exitPromise: Promise<void>) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.exitPromise = exitPromise;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-cal-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
      proc.once("close", () => resolve());
    });

    try {
      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stderr = "";
        const finish = (err: Error | null, value?: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err);
          else resolve(value!);
        };
        const timer = setTimeout(
          () => finish(new Error(`Timed out waiting for Chrome DevTools port (${stderr.slice(0, 300)})`)),
          CHROME_BOOT_TIMEOUT_MS,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WS timeout")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => { clearTimeout(wsTimer); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(wsTimer); reject(new Error("CDP WS error")); }, { once: true });
      });

      const session = new HeadlessCdpSession(proc, ws, userDataDir, exitPromise);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS))]);
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: scheme }],
    });
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    let scriptId: string | null = null;
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })) as {
        identifier?: string;
      };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil("document.readyState === 'complete'", "readyState complete");
    } finally {
      if (scriptId) {
        await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      }
    }
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown"}`,
      );
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, text: (document.body?.innerText || "").slice(0, 500) })`,
    ).catch(() => "diag-failed");
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS))]);
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS))]);
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
  }
}

describe("P0 Track 2: Calendar Noise Layering, Filtering & Semantic Preset Labels", () => {
  test("pure filter, total category partition, month-cell layering, and dynamic semantic badges emit 0 raw preset: strings", () => {
    const todayKey = "2026-12-21";
    const dataset = buildRealisticCalendarDataset(todayKey, Date.parse("2026-12-21T08:00:00+08:00"));
    assert.equal(dataset.length, MIXED_USER_COUNT + MIXED_GROUP_COUNT + COMPLETED_COUNT + DAILY_ROUTINE_COUNT);

    // Total partition invariant across all tasks (hideDone: false)
    const allCounts = countCalendarCategories(dataset, { hideDone: false, priority: "all", query: "" });
    assert.equal(allCounts.mine + allCounts.routine + allCounts.group, allCounts.all);
    assert.equal(allCounts.routine, DAILY_ROUTINE_COUNT);
    assert.equal(allCounts.group, MIXED_GROUP_COUNT);
    assert.equal(allCounts.mine, MIXED_USER_COUNT + COMPLETED_COUNT);

    // Default hideDone: true hides all 10 completed items and reports exact folded count
    const activeCounts = countCalendarCategories(dataset, { hideDone: true, priority: "all", query: "" });
    assert.equal(activeCounts.all, MIXED_USER_COUNT + MIXED_GROUP_COUNT + DAILY_ROUTINE_COUNT);
    assert.equal(countHiddenDoneTasks(dataset, { category: "all", priority: "all", query: "" }), COMPLETED_COUNT);

    // P0-P1 focus excludes P2 low-priority items
    const focused = filterCalendarTasks(dataset, {
      ...DEFAULT_CALENDAR_FILTER_STATE,
      priority: "focus",
    });
    assert.ok(focused.length > 0);
    assert.equal(focused.every((t) => t.priority === "p0" || t.priority === "p1"), true);

    // Today layering separates 3 daily routines out of primary user slots in "all" mode
    const todayVisible = filterCalendarTasks(dataset, DEFAULT_CALENDAR_FILTER_STATE).filter((t) => t.dateKey === todayKey);
    const splitAll = partitionDayTasksForLayering(todayVisible, "all");
    assert.equal(splitAll.routines.length, DAILY_ROUTINE_COUNT);
    assert.equal(splitAll.primary.length, 7); // 5 user + 2 group
    assert.equal(splitAll.primary.every((t) => !t.sourceRef?.startsWith("preset:")), true);

    // Explicit "routine" category promotes routines into primary
    const todayRoutinesOnly = filterCalendarTasks(dataset, { ...DEFAULT_CALENDAR_FILTER_STATE, category: "routine" }).filter(
      (t) => t.dateKey === todayKey,
    );
    const splitRoutine = partitionDayTasksForLayering(todayRoutinesOnly, "routine");
    assert.equal(splitRoutine.primary.length, DAILY_ROUTINE_COUNT);
    assert.equal(splitRoutine.routines.length, 0);

    // Dynamic semantic formatting NEVER exposes raw `preset:` anywhere
    for (const t of dataset) {
      const recBadge = formatTaskRecurrenceBadge(t);
      const srcBadge = formatTaskSourceBadge(t, "助理创建");
      const detailRef = formatTaskDetailSourceRef(t, "助理创建");
      for (const s of [recBadge ?? "", srcBadge, detailRef ?? ""]) {
        assert.equal(s.includes("preset:"), false, `raw preset: leaked in "${s}"`);
      }
    }

    const mb = dataset.find((t) => t.sourceRef === "preset:morning_briefing")!;
    assert.equal(formatTaskRecurrenceBadge(mb), "每天 09:30 · 自动执行");
    assert.equal(formatTaskSourceBadge(mb, "助理创建"), "助理定时");
    assert.equal(formatTaskDetailSourceRef(mb, "助理创建"), "每天 09:30 · 自动执行");
    assert.equal(classifyTaskCategory(mb), "routine");
    assert.equal(
      formatTaskRecurrenceBadge({
        recurrence: { kind: "weekdays", times: ["09:15", "13:05"] },
        triggerAssistant: true,
      }),
      "工作日 09:15/13:05 · 自动执行",
    );
    assert.equal(
      formatTaskRecurrenceBadge({
        recurrence: { kind: "daily", times: ["22:30"], paused: true },
        triggerAssistant: true,
      }),
      "每天 22:30 · 已暂停",
    );
    assert.equal(CALENDAR_CATEGORY_OPTIONS.length, 4);
  });

  test("Desktop applyAssistantOnboarding local fallback attaches daily recurrence & idempotently revives/deduplicates legacy presets", async () => {
    const origFetch = globalThis.fetch;
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "track2-local-recur" });
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    globalThis.fetch = async () => new Response("Not Found", { status: 404 });

    try {
      // Seed 2 legacy done duplicates with custom time 08:15 (no recurrence) + 1 stale active 2026-12-16 todo with custom 14:30 (no recurrence)
      createTaskCard({
        title: "早间速览",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        status: "done",
        priority: "p2",
      });
      createTaskCard({
        title: "早间速览",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        status: "done",
        priority: "p2",
      });
      // P1-1: stale active legacy task on 2026-12-16 without recurrence must NOT be bypassed by short-circuit!
      createTaskCard({
        title: "订阅巡检",
        source: "assistant",
        sourceRef: "preset:rss_source_digest",
        dateKey: "2026-12-16",
        scheduledTime: "14:30",
        status: "todo",
        priority: "p2",
      });

      const today = formatDateKey();
      const res = await applyAssistantOnboarding({ presets: PRESET_AUTOMATIONS.map((p) => p.id) });
      assert.equal(res.seededTasks, 2, "revived done morning_briefing + new daily_memory_digest count as seeded; healed active rss stays existing");
      const tasks = taskBoardStore.get().tasks;
      assert.equal(tasks.length, 3, "duplicates must be pruned so strictly 3 preset tasks exist");

      const mb = tasks.find((t) => t.sourceRef === "preset:morning_briefing")!;
      assert.equal(mb.status, "todo");
      assert.equal(mb.scheduledTime, "08:15", "reviving done preset must preserve custom 08:15 schedule");
      assert.deepEqual(mb.recurrence?.times, ["08:15"]);
      assert.ok(mb.dateKey >= today);

      const rss = tasks.find((t) => t.sourceRef === "preset:rss_source_digest")!;
      assert.equal(rss.status, "todo");
      assert.equal(rss.triggerAssistant, true);
      assert.equal(rss.scheduledTime, "14:30", "healing stale active preset must preserve custom 14:30");
      assert.equal(rss.recurrence?.kind, "daily");
      assert.deepEqual(rss.recurrence?.times, ["14:30"]);
      assert.ok(rss.dateKey >= today, "healing stale 2026-12-16 active preset must advance dateKey to today or tomorrow");

      // P0-2: Editing scheduledTime on single-slot recurring task syncs recurrence.times & semantic badge immediately
      const editedMb = updateTaskCard(mb.id, { scheduledTime: "08:00" })!;
      assert.equal(editedMb.scheduledTime, "08:00");
      assert.deepEqual(editedMb.recurrence?.times, ["08:00"]);
      assert.equal(formatTaskRecurrenceBadge(editedMb), "每天 08:00 · 自动执行");

      // Multi-slot recurring task preserves all slots when editing scheduledTime
      const multiSlot = createTaskCard({
        title: "多时段巡检",
        dateKey: today,
        scheduledTime: "09:15",
        triggerAssistant: true,
        recurrence: { kind: "weekdays", times: ["09:15", "13:05", "14:35"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      });
      const editedMulti = updateTaskCard(multiSlot.id, { scheduledTime: "09:20" })!;
      assert.deepEqual(editedMulti.recurrence?.times, ["09:15", "13:05", "14:35"]);

      // Repeat call on healthy presets short-circuits idempotently
      const res2 = await applyAssistantOnboarding({ presets: PRESET_AUTOMATIONS.map((p) => p.id) });
      assert.equal(res2.seededTasks, 0);
      assert.equal(res2.existingPresets.length, 3);
      assert.equal(taskBoardStore.get().tasks.filter((t) => t.sourceRef?.startsWith("preset:")).length, 3);
    } finally {
      globalThis.fetch = origFetch;
      taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    }
  });

  test("Real Headless Chrome: 30 mixed + 3 daily routines + 10 done tasks -> layered month cells, all filter switches, 0 preset: strings, Light+Dark & Wide+Narrow 0 clip/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-cal-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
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
    const dataset = buildRealisticCalendarDataset(todayKey, nowTs);
    const boardEntries: Record<string, unknown> = {};
    for (let i = 0; i < dataset.length; i += 1) {
      const task = dataset[i]!;
      boardEntries[`task:${task.id}`] = {
        kind: "task",
        id: task.id,
        version: i + 1,
        savedAt: nowTs,
        mutation: `seed-${i + 1}`,
        value: task,
      };
    }

    const demoOwnerKey = JSON.stringify(["demo://local", "demo-cal-viewer"]);
    const boardStorageKey = `herdr-pocket-task-board-v1:${demoOwnerKey}`;
    const boardPayload = JSON.stringify({
      board: { cursor: dataset.length, entries: boardEntries },
      feeds: [],
    });

    const buildInitScript = (theme: "light" | "dark") => `
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
        server: "demo://local",
        lastServer: "demo://local",
        deviceName: "Test Mac",
        deviceId: "demo-cal-viewer",
        token: "demo-token"
      }));
      localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
        theme: ${JSON.stringify(theme)},
        onboarding: "done",
        tutorialStatus: 2,
        h5LayoutMode: "desktop"
      }));
      localStorage.setItem(${JSON.stringify(boardStorageKey)}, ${JSON.stringify(boardPayload)});
    `;

    const openCalendarAndVerify = async (theme: "light" | "dark", vp: { width: number; height: number }) => {
      await browser!.setColorScheme(theme);
      await browser!.setViewport(vp.width, vp.height);
      await browser!.navigate(appUrl, buildInitScript(theme));

      // Dismiss any first-run modal and navigate to Task Calendar via sidebar
      await browser!.waitUntil<boolean>(
        `(() => {
          const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
          if (later instanceof HTMLElement) later.click();
          const entry = document.querySelector('[data-testid="sidebar-tasks-entry"]');
          if (entry instanceof HTMLElement && entry.getClientRects().length > 0) {
            entry.click();
            return true;
          }
          return Boolean(document.querySelector('[data-testid="task-board-view"]'));
        })()`,
        `open TaskBoardView (${theme} ${vp.width}x${vp.height})`,
      );
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-${todayKey}"]'))`,
        `today month cell rendered (${theme})`,
      );
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      // 1. ZERO raw `preset:` anywhere in visible text, titles, or aria-labels
      const presetAudit = await browser!.eval<{ textLeak: boolean; attrLeak: string | null }>(`(() => {
        const root = document.querySelector('[data-testid="task-board-view"]');
        if (!root) return { textLeak: true, attrLeak: "missing-root" };
        const textLeak = (root.textContent || "").includes("preset:");
        let attrLeak = null;
        for (const el of root.querySelectorAll("[title],[aria-label]")) {
          const t = el.getAttribute("title") || "";
          const a = el.getAttribute("aria-label") || "";
          if (t.includes("preset:") || a.includes("preset:")) {
            attrLeak = t || a;
            break;
          }
        }
        return { textLeak, attrLeak };
      })()`);
      assert.equal(presetAudit.textLeak, false, `${theme} ${vp.width}x${vp.height}: DOM text must contain ZERO raw preset:`);
      assert.equal(presetAudit.attrLeak, null, `${theme} ${vp.width}x${vp.height}: DOM title/aria-label must contain ZERO raw preset:`);

      // 2. Month cell for today prioritizes user todos in its 3 pill slots (0 routines, 0 done) + renders compact routine chip
      const todayCellAudit = await browser!.eval<{
        pillIds: string[];
        routineChipText: string | null;
        routineGroupPresent: boolean;
        routineBadges: string[];
      }>(`(() => {
        const cell = document.querySelector('[data-testid="task-month-cell-${todayKey}"]');
        const pills = [...(cell?.querySelectorAll('[data-testid^="task-month-pill-"]') || [])].map(
          (el) => el.getAttribute("data-testid") || "",
        );
        const chip = cell?.querySelector('[data-testid="task-month-cell-routine-${todayKey}"]');
        const routineGroup = document.querySelector('[data-testid="task-side-routine-group"]');
        const badges = [...(routineGroup?.querySelectorAll('[data-testid="task-card-recurrence-badge"]') || [])].map(
          (el) => (el.textContent || "").trim(),
        );
        return {
          pillIds: pills,
          routineChipText: chip ? (chip.textContent || "").trim() : null,
          routineGroupPresent: Boolean(routineGroup),
          routineBadges: badges,
        };
      })()`);
      assert.equal(todayCellAudit.pillIds.length, MONTH_CELL_PRIMARY_SLOTS, "today month cell must fill all 3 primary slots with core tasks");
      assert.equal(
        todayCellAudit.pillIds.every((id) => !id.includes("preset-task-") && !id.includes("done-task-")),
        true,
        `today 3 month-cell slots must hold core incomplete tasks only, got ${JSON.stringify(todayCellAudit.pillIds)}`,
      );
      assert.equal(todayCellAudit.routineChipText, "助理定时 3");
      assert.equal(todayCellAudit.routineGroupPresent, true, "side panel must render dedicated 助理定时 group");
      assert.equal(todayCellAudit.routineBadges.includes("每天 09:30 · 自动执行"), true);
      assert.equal(todayCellAudit.routineBadges.includes("每天 14:00 · 自动执行"), true);
      assert.equal(todayCellAudit.routineBadges.includes("每天 22:30 · 自动执行"), true);

      // P2-1: Right side-panel subtitle reflects full-day completed ratio (4/14) even when hideDone is ON
      const subText = await browser!.eval<string>(
        `(document.querySelector(".tb-side-sub-copy")?.textContent || "").trim()`,
      );
      assert.match(subText, /已完成 4\/14/, `side subtitle must report full-day completed count 4/14 even with hideDone ON, got "${subText}"`);

      // 3. Zero clipping & zero elementFromPoint occlusion on all visible filter controls, search box (center + right clear zone),
      //    topbar controls, and routine chip — even with a real 352px top-right floating PiP mounted!
      const geomAudit = await browser!.eval<{ failures: string[] }>(`(() => {
        const pipProbe = document.createElement("div");
        pipProbe.setAttribute("data-testid", "qa-pip-probe");
        pipProbe.style.cssText = [
          "position:fixed",
          "top:${FLOATING_PIP_TOP_PX}px",
          "right:${FLOATING_PIP_RIGHT_PX}px",
          "width:${FLOATING_PIP_WIDTH_PX}px",
          "height:${FLOATING_PIP_HEIGHT_PX}px",
          "z-index:90",
          "pointer-events:auto",
        ].join(";");
        document.body.appendChild(pipProbe);
        try {
          const pipRect = pipProbe.getBoundingClientRect();
          const selectors = [
            '[data-testid="task-board-view-month"]',
            '[data-testid="task-board-view-week"]',
            '[data-testid="task-board-view-agenda"]',
            '[data-testid="task-board-new-btn"]',
            '[data-testid="task-filter-all"]',
            '[data-testid="task-filter-mine"]',
            '[data-testid="task-filter-routine"]',
            '[data-testid="task-filter-group"]',
            '[data-testid="task-filter-hide-done"]',
            '[data-testid="task-filter-priority-focus"]',
            '[data-testid="task-board-search"]',
            '[data-testid="task-month-cell-routine-${todayKey}"]',
          ];
          const failures = [];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (!(el instanceof HTMLElement)) {
              failures.push(sel + ":missing");
              continue;
            }
            const r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) {
              failures.push(sel + ":zero-rect");
              continue;
            }
            if (r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5) {
              failures.push(sel + ":clipped:" + JSON.stringify({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight }));
              continue;
            }
            if (sel.includes("task-month-cell-routine-")) {
              const cellEl = el.closest(".tb-month-cell");
              if (cellEl) {
                const cr = cellEl.getBoundingClientRect();
                if (r.right > cr.right + 1 || r.bottom > cr.bottom + 1) {
                  failures.push(sel + ":clipped-in-cell:" + JSON.stringify({ r, cr }));
                  continue;
                }
              }
            }
            if (sel === '[data-testid="task-board-search"]') {
              const overlapsPip = !(r.right <= pipRect.left || r.left >= pipRect.right || r.bottom <= pipRect.top || r.top >= pipRect.bottom);
              if (overlapsPip) {
                failures.push(sel + ":overlaps-352px-pip:" + JSON.stringify({ searchRight: r.right, pipLeft: pipRect.left, searchTop: r.top, pipTop: pipRect.top }));
                continue;
              }
              const rightClearX = r.right - 6;
              const rightClearEl = document.elementFromPoint(rightClearX, r.top + r.height / 2);
              const wrap = el.closest(".tb-search-wrap") || el;
              if (!rightClearEl || (rightClearEl !== el && !wrap.contains(rightClearEl))) {
                failures.push(sel + ":right-clear-occluded-by:" + (rightClearEl ? (rightClearEl.getAttribute("data-testid") || rightClearEl.className || rightClearEl.tagName) : "null"));
                continue;
              }
            }
            const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!topEl || (topEl !== el && !el.contains(topEl) && !topEl.contains(el))) {
              failures.push(sel + ":occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null"));
            }
          }
          return { failures };
        } finally {
          pipProbe.remove();
        }
      })()`);
      assert.deepEqual(geomAudit.failures, [], `${theme} ${vp.width}x${vp.height}: geometry/hit-test failures`);
    };

    // Pass 1: Light Wide (1440x900) + full interactive filter & drawer walkthrough
    await openCalendarAndVerify("light", WIDE_VIEWPORT);

    // Click each category filter & verify exact task sets
    await browser.eval(`document.querySelector('[data-testid="task-filter-mine"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const mineSideIds = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || "")`,
    );
    assert.ok(mineSideIds.length > 0 && mineSideIds.every((id) => id.startsWith("user-todo-")), `mine filter mismatch: ${JSON.stringify(mineSideIds)}`);

    await browser.eval(`document.querySelector('[data-testid="task-filter-routine"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const routineSideIds = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || "")`,
    );
    assert.equal(routineSideIds.length, DAILY_ROUTINE_COUNT);
    assert.equal(routineSideIds.every((id) => id.startsWith("preset-task-")), true);

    // Click a routine card to open TaskDetailDrawer and verify 0 raw `preset:` inside drawer
    await browser.eval(`document.querySelector('[data-task-id="preset-task-morning_briefing"]').click()`);
    await browser.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-detail-drawer"]'))`, "task detail drawer opened");
    const drawerCheck = await browser.eval<{ refText: string; hasRawPreset: boolean }>(`(() => {
      const modal = document.querySelector('[data-testid="task-detail-modal"]');
      const refEl = document.querySelector('[data-testid="task-detail-source-ref"]');
      return {
        refText: (refEl?.textContent || "").trim(),
        hasRawPreset: (modal?.textContent || "").includes("preset:"),
      };
    })()`);
    assert.equal(drawerCheck.hasRawPreset, false, "TaskDetailDrawer must NEVER expose raw preset:");
    assert.match(drawerCheck.refText, /每天 09:30 · 自动执行/);
    await browser.eval(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
    await browser.waitUntil<boolean>(`!document.querySelector('[data-testid="task-detail-drawer"]')`, "task detail drawer closed");

    // Switch to 群聊提炼
    await browser.eval(`document.querySelector('[data-testid="task-filter-group"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const groupSideIds = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || "")`,
    );
    assert.ok(groupSideIds.length === 2 && groupSideIds.every((id) => id.startsWith("side-group-")), `group filter mismatch: ${JSON.stringify(groupSideIds)}`);

    // Switch back to 全部 + toggle 隐藏已完成 OFF -> done items appear -> toggle back ON -> done items disappear
    await browser.eval(`document.querySelector('[data-testid="task-filter-all"]').click()`);
    await browser.eval(`document.querySelector('[data-testid="task-filter-hide-done"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const withDoneIds = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || "")`,
    );
    assert.equal(withDoneIds.some((id) => id.startsWith("done-task-")), true, "toggling hideDone OFF must reveal completed tasks");

    await browser.eval(`document.querySelector('[data-testid="task-filter-hide-done"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const hiddenAgainIds = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || "")`,
    );
    assert.equal(hiddenAgainIds.some((id) => id.startsWith("done-task-")), false, "toggling hideDone ON must re-hide completed tasks");

    // Toggle P0-P1 focus -> verify zero P2 tasks visible, then toggle back OFF
    await browser.eval(`document.querySelector('[data-testid="task-filter-priority-focus"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const focusedPris = await browser.eval<string[]>(
      `[...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-priority") || "")`,
    );
    assert.ok(focusedPris.length > 0 && focusedPris.every((p) => p === "p0" || p === "p1"));
    await browser.eval(`document.querySelector('[data-testid="task-filter-priority-focus"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // Click collapse toggle on routine group twice (collapse -> expand), then click month-cell routine chip (`助理定时 3`) -> switches cleanly to 助理定时 filter
    await browser.eval(`document.querySelector('[data-testid="task-side-routine-toggle"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    assert.equal(
      await browser.eval<string>(`document.querySelector('[data-testid="task-side-routine-toggle"]').getAttribute("aria-expanded")`),
      "false",
    );
    await browser.eval(`document.querySelector('[data-testid="task-side-routine-toggle"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    assert.equal(
      await browser.eval<string>(`document.querySelector('[data-testid="task-side-routine-toggle"]').getAttribute("aria-expanded")`),
      "true",
      "toggling routine header must re-expand 助理定时 group",
    );
    await browser.eval(`document.querySelector('[data-testid="task-month-cell-routine-${todayKey}"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    assert.equal(
      await browser.eval<string>(`document.querySelector('[data-testid="task-filter-routine"]').getAttribute("aria-pressed")`),
      "true",
      "clicking month-cell 助理定时 chip must switch directly into 助理定时 view",
    );
    await browser.eval(`document.querySelector('[data-testid="task-filter-all"]').click()`);
    await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // Verify Week view and Agenda view render cleanly with 0 raw `preset:` strings
    for (const [tabTestId, layoutTestId] of [
      ["task-board-view-week", "task-week-layout"],
      ["task-board-view-agenda", "task-agenda-view"],
    ] as const) {
      await browser.eval(`document.querySelector('[data-testid="${tabTestId}"]').click()`);
      await browser.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="${layoutTestId}"]'))`, `${layoutTestId} mounted`);
      const hasRaw = await browser.eval<boolean>(`(document.querySelector('[data-testid="task-board-view"]')?.textContent || "").includes("preset:")`);
      assert.equal(hasRaw, false, `${layoutTestId} must contain ZERO raw preset:`);
    }
    await browser.eval(`document.querySelector('[data-testid="task-board-view-month"]').click()`);

    // Pass 2: Light Mid (1370x900) & Dark Wide (1440x900)
    await openCalendarAndVerify("light", MID_VIEWPORT);
    await openCalendarAndVerify("dark", WIDE_VIEWPORT);

    // Pass 3: Dark Mid (1370x900), Light Narrow (1024x768) & Dark Narrow (1024x768)
    await openCalendarAndVerify("dark", MID_VIEWPORT);
    await openCalendarAndVerify("light", NARROW_VIEWPORT);
    await openCalendarAndVerify("dark", NARROW_VIEWPORT);

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
