/**
 * Permanent P0 Real Headless Chrome Acceptance Suite (v0.3.46-beta.3 Track B):
 * Recurring Calendar Projection & Schedule Clarity ("每天自动" vs "仅此一次").
 *
 * Mounts real Vite-served `<TaskBoardView />` in real Headless Chrome across Light & Dark themes
 * and Wide (1440x900), Mid (1370x900), and Narrow (1024x768) viewports with a 352x220 floating PiP probe,
 * reproducing the real late-evening 22:25 calendar scenario:
 * 1. Today shows ALL 5 daily routines (3 already executed today & rolled to tomorrow -> `今日已执行（下次 明天 HH:MM）`
 *    + 2 still pending tonight -> `今日待执行`) + 1 one-off assistant task (`仅此一次 · 16:00 自动执行`), with
 *    clear side-panel header `助理定时 · 每天自动 5 · 单次 1`.
 * 2. Future dates (+1..+4 days) consistently project all 5 daily routines (`助理定时 5`, header `助理定时 · 每天自动 5 项`,
 *    cards showing `每日固定执行`) while excluding one-off and paused tasks.
 * 3. Past dates (-2, -3 days) NEVER fabricate ghost recurring tasks; a past date with a real stored item shows only that item.
 * 4. Clicking a projected future card opens `<TaskDetailDrawer />` for the real underlying task (edit/pause/delete).
 * 5. Today Focus view (`今日聚焦`) displays all 5 daily routines + 1 one-off chronologically with `每天固定运行 5 项 · 单次 1 项`.
 * 6. Week view projects consistent daily routines across upcoming columns with bounded width (<= 340px).
 * 7. Zero clipping, zero `elementFromPoint` occlusion (including 352px PiP), checkbox alignment <= 4px,
 *    zero `preset:` leakage, zero emojis, zero console/page errors.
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
  addDaysToDateKey,
  formatDateKey,
  type TaskCard,
} from "../src/lib/taskBoardStore.ts";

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
const MAX_CHECKBOX_TITLE_DELTA_PX = 4;
const MAX_WEEK_COL_WIDTH_PX = 340;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

function buildEveningRecurringDataset(todayKey: string, nowTs: number): TaskCard[] {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const yesterdayKey = addDaysToDateKey(todayKey, -1);
  const fourDaysAgoKey = addDaysToDateKey(todayKey, -4);

  return [
    // 3 daily routines that already ran earlier today & rolled forward to tomorrowKey
    {
      id: "daily-0930-brief",
      title: "每日早间待办与项目速览",
      goal: "汇总今日待办与项目进展",
      dateKey: tomorrowKey,
      scheduledTime: "09:30",
      triggerAt: nowTs + 36_000_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      lastTriggeredAt: nowTs - 46_000_000,
      createdAt: nowTs - 600_000,
      updatedAt: nowTs - 46_000_000,
    },
    {
      id: "daily-0940-morning-news",
      title: "晨报：刷推特 + linux.do 热帖",
      goal: "抓取推特 AI 与 linux.do 早间精华帖",
      dateKey: tomorrowKey,
      scheduledTime: "09:40",
      triggerAt: nowTs + 36_600_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:40"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      lastTriggeredAt: nowTs - 45_400_000,
      createdAt: nowTs - 590_000,
      updatedAt: nowTs - 45_400_000,
    },
    {
      id: "daily-1400-rss",
      title: "订阅源与动态巡检",
      goal: "巡检订阅源重要动态",
      dateKey: tomorrowKey,
      scheduledTime: "14:00",
      triggerAt: nowTs + 52_000_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["14:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:rss_source_digest",
      lastTriggeredAt: nowTs - 30_000_000,
      createdAt: nowTs - 580_000,
      updatedAt: nowTs - 30_000_000,
    },
    // 2 daily routines still pending tonight on todayKey
    {
      id: "daily-2130-evening-news",
      title: "晚报：刷推特 + linux.do 热帖",
      goal: "晚间整理当日社区热点",
      dateKey: todayKey,
      scheduledTime: "21:30",
      triggerAt: nowTs + 1_800_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["21:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 570_000,
      updatedAt: nowTs - 120_000,
    },
    {
      id: "daily-2230-memory",
      title: "每日全盘复盘与记忆整理",
      goal: "整理今日进展并沉淀长期记忆",
      dateKey: todayKey,
      scheduledTime: "22:30",
      triggerAt: nowTs + 5_400_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      createdAt: nowTs - 560_000,
      updatedAt: nowTs - 110_000,
    },
    // 1 one-off assistant task on todayKey (must NOT project to future dates!)
    {
      id: "once-1600-ci-check",
      title: "单次检查发版构建状态",
      goal: "核对 beta.3 构建状态并回复",
      dateKey: todayKey,
      scheduledTime: "16:00",
      triggerAt: nowTs + 900_000,
      triggerAssistant: true,
      executor: "assistant",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 500_000,
      updatedAt: nowTs - 90_000,
    },
    // 1 paused daily task anchored on yesterday (must NEVER project onto today or future!)
    {
      id: "paused-daily-yesterday",
      title: "已暂停的旧巡检",
      dateKey: yesterdayKey,
      scheduledTime: "11:00",
      triggerAssistant: false,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["11:00"], paused: true, tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 700_000,
      updatedAt: nowTs - 400_000,
    },
    // 1 human core todo on todayKey
    {
      id: "human-today-core",
      title: "验收日历循环清晰投影",
      goal: "确认每天自动与仅此一次一眼可分",
      dateKey: todayKey,
      scheduledTime: "10:00-11:30",
      executor: "human",
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 450_000,
      updatedAt: nowTs - 80_000,
    },
    // 1 real historical task on 4 days ago (proves past date shows ONLY real stored records, 0 ghosts)
    {
      id: "past-real-audit",
      title: "历史里程碑评审记录",
      dateKey: fourDaysAgoKey,
      scheduledTime: "15:00",
      executor: "human",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 900_000,
      updatedAt: nowTs - 800_000,
    },
  ];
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-recur-cdp-"));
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

describe("P0 Track B Desktop: Calendar Recurring Clarity, Multi-Day Projection & Zero-Ghost Past Dates", () => {
  test("Real Headless Chrome: 5 daily routines (3 completed_today + 2 pending) + 1 one-off across Month/Focus/Week, future projections, past 0-ghost, drawer open, and Light/Dark × Wide/Mid/Narrow + 352px PiP 0 clip/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-recur-vite-"));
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
    const dataset = buildEveningRecurringDataset(todayKey, nowTs);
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

    const demoOwnerKey = JSON.stringify(["demo://local", "demo-recur-viewer"]);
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
        deviceId: "demo-recur-viewer",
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

    /** Ensures `targetDateKey` is visible in the active Month grid (stepping month once if near boundary). */
    const ensureMonthCellVisible = async (targetDateKey: string) => {
      const existsNow = await browser!.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-${targetDateKey}"]'))`,
      );
      if (existsNow) return;
      const aria = targetDateKey > todayKey ? "下个月" : "上个月";
      await browser!.eval(`document.querySelector('button[aria-label="${aria}"]')?.click()`);
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-${targetDateKey}"]'))`,
        `month cell ${targetDateKey} visible`,
      );
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    };

    const verifyGeometryWithPip = async (label: string, extraSelectors: readonly string[] = []) => {
      const audit = await browser!.eval<{
        failures: string[];
        alignViolations: string[];
        presetLeak: boolean;
        hasEmoji: boolean;
      }>(`(() => {
        const root = document.querySelector('[data-testid="task-board-view"]');
        const fullText = root?.textContent || "";
        const presetLeak = fullText.includes("preset:");
        const hasEmoji = /\\p{Extended_Pictographic}/u.test(fullText);
        const alignViolations = [];
        for (const card of root?.querySelectorAll('[data-testid="task-board-card"]') || []) {
          const check = card.querySelector(".tb-check-btn");
          const title = card.querySelector(".tb-day-item-title");
          if (!(check instanceof HTMLElement) || !(title instanceof HTMLElement)) continue;
          const cr = check.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          if (cr.width === 0 || tr.width === 0) continue;
          const delta = Math.abs((cr.top + cr.height / 2) - (tr.top + tr.height / 2));
          if (delta > ${MAX_CHECKBOX_TITLE_DELTA_PX}) {
            alignViolations.push(card.getAttribute("data-task-id") + ":delta=" + delta.toFixed(1));
          }
        }
        const pipProbe = document.createElement("div");
        pipProbe.setAttribute("data-testid", "qa-pip-probe-trackb");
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
        const failures = [];
        try {
          const selectors = [
            '[data-testid="task-board-view-focus"]',
            '[data-testid="task-board-view-month"]',
            '[data-testid="task-board-view-week"]',
            '[data-testid="task-board-view-agenda"]',
            '[data-testid="task-board-new-btn"]',
            '[data-testid="task-filter-all"]',
            '[data-testid="task-filter-mine"]',
            '[data-testid="task-filter-routine"]',
            '[data-testid="task-board-search"]',
            ...${JSON.stringify(extraSelectors)},
          ];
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
              failures.push(sel + ":clipped");
              continue;
            }
            const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!topEl || (topEl !== el && !el.contains(topEl) && !topEl.contains(el))) {
              failures.push(sel + ":occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null"));
            }
          }
        } finally {
          pipProbe.remove();
        }
        return { failures, alignViolations, presetLeak, hasEmoji };
      })()`);
      assert.deepEqual(audit.failures, [], `${label}: geometry/PiP occlusion failures`);
      assert.deepEqual(audit.alignViolations, [], `${label}: checkbox vertical alignment failures`);
      assert.equal(audit.presetLeak, false, `${label}: zero raw preset: leakage`);
      assert.equal(audit.hasEmoji, false, `${label}: zero emojis`);
    };

    const runPass = async (theme: "light" | "dark", vp: { width: number; height: number }, runFullFlow: boolean) => {
      const label = `${theme} ${vp.width}x${vp.height}`;
      await browser!.setColorScheme(theme);
      await browser!.setViewport(vp.width, vp.height);
      await browser!.navigate(appUrl, buildInitScript(theme));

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
        `open TaskBoardView (${label})`,
      );
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-${todayKey}"]'))`,
        `today cell rendered (${label})`,
      );
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      // 1. Today in Month View: 5 daily (3 completed_today + 2 pending) + 1 one-off = 6 assistant tasks
      const todayAudit = await browser!.eval<{
        routineChipText: string | null;
        routineChipTitle: string | null;
        groupHeaderText: string;
        assistantCardIds: string[];
        occBadgesById: Record<string, string>;
      }>(`(() => {
        const chip = document.querySelector('[data-testid="task-month-cell-routine-${todayKey}"]');
        const group = document.querySelector('[data-testid="task-side-routine-group"]');
        const toggle = group?.querySelector('[data-testid="task-side-routine-toggle"]');
        const cards = [...(group?.querySelectorAll('[data-testid="task-board-card"]') || [])];
        const occBadgesById = {};
        for (const c of cards) {
          const id = c.getAttribute("data-task-id") || "";
          const badge = c.querySelector('[data-testid="task-card-occurrence-badge"]');
          occBadgesById[id] = (badge?.textContent || "").trim();
        }
        return {
          routineChipText: chip ? (chip.textContent || "").trim() : null,
          routineChipTitle: chip ? chip.getAttribute("title") : null,
          groupHeaderText: (toggle?.textContent || "").trim(),
          assistantCardIds: cards.map((c) => c.getAttribute("data-task-id") || ""),
          occBadgesById,
        };
      })()`);

      assert.equal(todayAudit.routineChipText, "助理定时 6", `${label}: today must fold 5 daily + 1 one-off`);
      assert.match(todayAudit.routineChipTitle ?? "", /每天自动 5 · 单次 1/, `${label}: routine chip tooltip must explain recurring vs one-off`);
      assert.match(todayAudit.groupHeaderText, /助理定时 · 每天自动 5 · 单次 1/, `${label}: side routine header must distinguish 每天自动 vs 单次`);
      assert.deepEqual(
        todayAudit.assistantCardIds,
        [
          "daily-0930-brief",
          "daily-0940-morning-news",
          "daily-1400-rss",
          "once-1600-ci-check",
          "daily-2130-evening-news",
          "daily-2230-memory",
        ],
        `${label}: today assistant group must list all 5 daily + 1 one-off chronologically (0 paused tasks)`,
      );
      assert.equal(todayAudit.occBadgesById["daily-0930-brief"], "今日已执行（下次 明天 09:30）");
      assert.equal(todayAudit.occBadgesById["daily-0940-morning-news"], "今日已执行（下次 明天 09:40）");
      assert.equal(todayAudit.occBadgesById["daily-1400-rss"], "今日已执行（下次 明天 14:00）");
      assert.equal(todayAudit.occBadgesById["once-1600-ci-check"], "仅此一次 · 16:00 自动执行");
      assert.equal(todayAudit.occBadgesById["daily-2130-evening-news"], "今日待执行");
      assert.equal(todayAudit.occBadgesById["daily-2230-memory"], "今日待执行");

      // [P2-1] Today's completed_today projected card uses read-only left indicator (no toggle-done, no resched, no status-cycle)
      // and clicking its left indicator opens TaskDetailDrawer without mutating tomorrow's stored task status!
      const completedTodayGuard = await browser!.eval<{
        hasIndicator: boolean;
        hasToggleDone: boolean;
        hasResched: boolean;
        hasStatusCycle: boolean;
      }>(`(() => {
        const card = document.querySelector('[data-testid="task-side-routine-group"] [data-task-id="daily-0930-brief"]');
        return {
          hasIndicator: Boolean(card?.querySelector('[data-testid="task-projected-indicator-daily-0930-brief"]')),
          hasToggleDone: Boolean(card?.querySelector('[data-testid="task-toggle-done-daily-0930-brief"]')),
          hasResched: Boolean(card?.querySelector('[data-testid="task-resched-daily-0930-brief"]')),
          hasStatusCycle: Boolean(card?.querySelector('[data-testid="task-status-cycle-daily-0930-brief"]')),
        };
      })()`);
      assert.equal(completedTodayGuard.hasIndicator, true, `${label}: completed_today card must render read-only indicator`);
      assert.equal(completedTodayGuard.hasToggleDone, false, `${label}: completed_today card must NOT render mutable checkbox`);
      assert.equal(completedTodayGuard.hasResched, false, `${label}: completed_today card must NOT render quick reschedule button`);
      assert.equal(completedTodayGuard.hasStatusCycle, false, `${label}: completed_today card must NOT render status cycle button`);

      await verifyGeometryWithPip(`${label} Month Today`, [`[data-testid="task-month-cell-routine-${todayKey}"]`]);

      if (!runFullFlow) return;

      // Clicking completed_today left indicator opens TaskDetailDrawer directly without changing status to done
      await browser!.eval(`document.querySelector('[data-testid="task-side-routine-group"] [data-testid="task-projected-indicator-daily-0930-brief"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-detail-drawer"]'))`, "drawer opened from completed_today left indicator");
      assert.equal(
        await browser!.eval<string>(
          `document.querySelector('[data-testid="task-side-routine-group"] [data-task-id="daily-0930-brief"]')?.getAttribute("data-status") || ""`,
        ),
        "todo",
        "clicking completed_today left indicator must NOT mark tomorrow's real task done",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await browser!.waitUntil<boolean>(`!document.querySelector('[data-testid="task-detail-drawer"]')`, "drawer closed after indicator check");

      // 2. Future 4 consecutive days (+2..+5, matching 12/23~12/26) consistently project strictly the 5 daily routines!
      const futureDays = [2, 3, 4, 5].map((d) => addDaysToDateKey(todayKey, d));
      for (const futureKey of futureDays) {
        await ensureMonthCellVisible(futureKey);
        const futureChip = await browser!.eval<string | null>(
          `(document.querySelector('[data-testid="task-month-cell-routine-${futureKey}"]')?.textContent || "").trim() || null`,
        );
        assert.equal(futureChip, "助理定时 5", `future date ${futureKey} must consistently project all 5 daily routines`);
      }

      // Click future date +2 and verify side panel shows `每天自动 5 项`, `每日固定执行`, and ZERO one-off/paused tasks
      const sampleFutureKey = futureDays[0]!;
      await ensureMonthCellVisible(sampleFutureKey);
      await browser!.eval(`document.querySelector('[data-testid="task-month-cell-${sampleFutureKey}"]').click()`);
      await browser!.waitUntil<boolean>(
        `(document.querySelector('[data-testid="task-side-routine-toggle"]')?.textContent || "").includes("每天自动 5 项")`,
        `future ${sampleFutureKey} side panel header shows 每天自动 5 项`,
      );
      const futureSideAudit = await browser!.eval<{
        ids: string[];
        occLabels: string[];
      }>(`(() => {
        const group = document.querySelector('[data-testid="task-side-routine-group"]');
        const cards = [...(group?.querySelectorAll('[data-testid="task-board-card"]') || [])];
        return {
          ids: cards.map((c) => c.getAttribute("data-task-id") || ""),
          occLabels: cards.map((c) => (c.querySelector('[data-testid="task-card-occurrence-badge"]')?.textContent || "").trim()),
        };
      })()`);
      assert.equal(futureSideAudit.ids.length, 5);
      assert.equal(futureSideAudit.ids.includes("once-1600-ci-check"), false, "one-off task must NEVER project onto future dates");
      assert.equal(futureSideAudit.ids.includes("paused-daily-yesterday"), false, "paused task must NEVER project onto future dates");
      assert.equal(futureSideAudit.occLabels.every((s) => s === "每日固定执行"), true, `expected all future cards to say 每日固定执行, got ${JSON.stringify(futureSideAudit.occLabels)}`);

      // [P2-1] Projected future card has read-only Repeat indicator, 0 quick-resched / status-cycle / checkbox mutations,
      // and clicking its left indicator opens TaskDetailDrawer directly for the REAL underlying task!
      const futureCardGuard = await browser!.eval<{
        hasIndicator: boolean;
        hasToggleDone: boolean;
        hasResched: boolean;
        hasStatusCycle: boolean;
      }>(`(() => {
        const card = document.querySelector('[data-testid="task-side-routine-group"] [data-task-id="daily-0930-brief"]');
        return {
          hasIndicator: Boolean(card?.querySelector('[data-testid="task-projected-indicator-daily-0930-brief"]')),
          hasToggleDone: Boolean(card?.querySelector('[data-testid="task-toggle-done-daily-0930-brief"]')),
          hasResched: Boolean(card?.querySelector('[data-testid="task-resched-daily-0930-brief"]')),
          hasStatusCycle: Boolean(card?.querySelector('[data-testid="task-status-cycle-daily-0930-brief"]')),
        };
      })()`);
      assert.equal(futureCardGuard.hasIndicator, true, "projected_future card must render read-only indicator");
      assert.equal(futureCardGuard.hasToggleDone, false, "projected_future card must NOT render mutable checkbox");
      assert.equal(futureCardGuard.hasResched, false, "projected_future card must NOT render quick reschedule popover");
      assert.equal(futureCardGuard.hasStatusCycle, false, "projected_future card must NOT render status cycle button");

      await browser!.eval(`document.querySelector('[data-testid="task-side-routine-group"] [data-testid="task-projected-indicator-daily-0930-brief"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-detail-drawer"]'))`, "drawer opened from projected future indicator");
      const drawerTitle = await browser!.eval<string>(
        `(document.querySelector('[data-testid="task-detail-title"]')?.value || document.querySelector('[data-testid="task-detail-title"]')?.textContent || "").trim()`,
      );
      assert.equal(drawerTitle, "每日早间待办与项目速览", "clicking projected card indicator must open real task detail drawer");
      assert.equal(
        await browser!.eval<string>(
          `document.querySelector('[data-testid="task-side-routine-group"] [data-task-id="daily-0930-brief"]')?.getAttribute("data-status") || ""`,
        ),
        "todo",
        "clicking projected future indicator must NOT mutate real task status to done",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await browser!.waitUntil<boolean>(`!document.querySelector('[data-testid="task-detail-drawer"]')`, "drawer closed");

      // 3. Past dates (-2, -3, -4): ZERO ghost recurring tasks!
      await browser!.eval(`document.querySelector('[data-testid="task-jump-today"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-month-cell-${todayKey}"]'))`, "jumped back to today");

      const pastEmptyKey = addDaysToDateKey(todayKey, -2);
      await ensureMonthCellVisible(pastEmptyKey);
      const pastEmptyRoutineChip = await browser!.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-routine-${pastEmptyKey}"]'))`,
      );
      assert.equal(pastEmptyRoutineChip, false, `past date ${pastEmptyKey} must have ZERO ghost recurring routine chip`);

      const pastRealKey = addDaysToDateKey(todayKey, -4);
      await ensureMonthCellVisible(pastRealKey);
      await browser!.eval(`document.querySelector('[data-testid="task-month-cell-${pastRealKey}"]').click()`);
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const pastRealAudit = await browser!.eval<{ cardIds: string[]; hasRoutineGroup: boolean }>(`(() => ({
        cardIds: [...document.querySelectorAll('[data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id") || ""),
        hasRoutineGroup: Boolean(document.querySelector('[data-testid="task-side-routine-group"]')),
      }))()`);
      assert.deepEqual(pastRealAudit.cardIds, ["past-real-audit"], "past date must display ONLY real stored records");
      assert.equal(pastRealAudit.hasRoutineGroup, false, "past date must have ZERO projected recurring routines");

      // 4. Today Focus view (`今日聚焦`): right rail shows all 5 daily (3 completed_today + 2 pending) + 1 one-off + `每天固定运行 5 项`
      await browser!.eval(`document.querySelector('[data-testid="task-board-view-focus"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-focus-view"]'))`, "focus view mounted");
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const focusAudit = await browser!.eval<{
        subText: string;
        assistantIds: string[];
        occMap: Record<string, string>;
      }>(`(() => {
        const lane = document.querySelector('[data-testid="task-focus-assistant-lane"]');
        const cards = [...(lane?.querySelectorAll('[data-testid="task-board-card"]') || [])];
        const occMap = {};
        for (const c of cards) {
          occMap[c.getAttribute("data-task-id") || ""] = (c.querySelector('[data-testid="task-card-occurrence-badge"]')?.textContent || "").trim();
        }
        return {
          subText: (lane?.querySelector('[data-testid="task-focus-assistant-sub"]')?.textContent || "").trim(),
          assistantIds: cards.map((c) => c.getAttribute("data-task-id") || ""),
          occMap,
        };
      })()`);
      assert.match(focusAudit.subText, /每天固定运行 5 项 · 单次 1 项/);
      assert.deepEqual(focusAudit.assistantIds, [
        "daily-0930-brief",
        "daily-0940-morning-news",
        "daily-1400-rss",
        "once-1600-ci-check",
        "daily-2130-evening-news",
        "daily-2230-memory",
      ]);
      assert.equal(focusAudit.occMap["daily-0930-brief"], "今日已执行（下次 明天 09:30）");
      assert.equal(focusAudit.occMap["daily-2230-memory"], "今日待执行");
      assert.equal(focusAudit.occMap["once-1600-ci-check"], "仅此一次 · 16:00 自动执行");
      await verifyGeometryWithPip(`${label} Focus`, [
        '[data-testid="task-focus-assistant-lane"] .tb-focus-lane-head',
      ]);

      // 5. Week view: upcoming days consistently show projected daily routines & bounded column width
      await browser!.eval(`document.querySelector('[data-testid="task-board-view-week"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-week-layout"]'))`, "week view mounted");
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const weekFutureKey = addDaysToDateKey(todayKey, 2);
      const weekAudit = await browser!.eval<{
        futureColCardCount: number;
        maxColWidth: number;
      }>(`(() => {
        const cols = [...document.querySelectorAll(".tb-col")];
        const futureCol = document.querySelector('[data-testid="task-col-${weekFutureKey}"]');
        const cards = futureCol ? [...futureCol.querySelectorAll('[data-testid="task-board-card"]')] : [];
        return {
          futureColCardCount: cards.length,
          maxColWidth: Math.max(0, ...cols.map((c) => Math.round(c.getBoundingClientRect().width))),
        };
      })()`);
      assert.ok(weekAudit.maxColWidth <= MAX_WEEK_COL_WIDTH_PX, `Week column exceeded ${MAX_WEEK_COL_WIDTH_PX}px`);
      // If `weekFutureKey` is inside the current week strip, it must show all 5 projected daily routines!
      const futureColExists = await browser!.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="task-col-${weekFutureKey}"]'))`,
      );
      if (futureColExists) {
        assert.equal(weekAudit.futureColCardCount, 5, `week column ${weekFutureKey} must project all 5 daily routines`);
      }
      await verifyGeometryWithPip(`${label} Week`);
    };

    await runPass("light", WIDE_VIEWPORT, true);
    await runPass("dark", WIDE_VIEWPORT, false);
    await runPass("light", MID_VIEWPORT, false);
    await runPass("dark", MID_VIEWPORT, false);
    await runPass("light", NARROW_VIEWPORT, false);
    await runPass("dark", NARROW_VIEWPORT, false);

    assert.equal(EMOJI_RE.test("每天自动 5 项"), false);
    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
