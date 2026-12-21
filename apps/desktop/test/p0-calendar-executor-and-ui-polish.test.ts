/**
 * Permanent P0 Real Headless Chrome Acceptance Suite (Track 13):
 * Calendar UI Polish, Clear「我来做」vs「助理定时」Ownership & New「今日聚焦」View.
 *
 * Mounts real Vite-served `<TaskBoardView />` in real Headless Chrome across Light & Dark themes
 * and Wide (1440x900) & Narrow (1024x768) viewports, covering:
 * - Explicit & backward-compatible executor classification (structured recurrence, legacy
 *   `side-schedule-v1:` without `recurrence`, `preset:*`, manual single-point `triggerAssistant: true`,
 *   vs legacy production human work-block ranges `T24 14:00-16:00` / `T19 09:30-11:30` & `[群提取·P1]`)
 * - Display-only stripping of `[群提取·P1]` prefixes without mutating stored `task.title`
 * - Zero `.tb-item-rail`, baseline-aligned circular checkbox (`|checkCenterY - titleCenterY| <= 4px`),
 *   bounded Week View column width (`<= 340px`, 0 ~1000px blowout even with 120-char subtitles)
 * - New「今日聚焦」two-column focus view (human left lane vs assistant right lane, quick-add,
 *   1-click postpone overdue, 1-click move to tomorrow, `localStorage` view persistence)
 * - Unified `执行方：我来做 | 助理自动做` toggle synced with `triggerAssistant` (zero dual-switch conflict)
 * - Zero clipping, zero `elementFromPoint` occlusion (with 352px PiP probe), zero console/page errors.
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
  createTaskCard,
  formatDateKey,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
} from "../src/lib/taskBoardStore.ts";
import {
  classifyTaskCategory,
  formatTaskDisplayTitle,
  formatTaskRecurrenceBadge,
  formatTaskSourceBadge,
  resolveTaskExecutor,
  sortFocusHumanTasks,
} from "../src/components/taskboard/taskCalendarFilter.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 2_000;
const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;

const WIDE_VIEWPORT = { width: 1440, height: 900 } as const;
const NARROW_VIEWPORT = { width: 1024, height: 768 } as const;
const MAX_WEEK_COL_WIDTH_PX = 340;
const MAX_CHECKBOX_TITLE_DELTA_PX = 4;
const MIN_WIDE_SIDE_PANEL_WIDTH_PX = 380;
const FLOATING_PIP_WIDTH_PX = 352;
const FLOATING_PIP_RIGHT_PX = 12;
const FLOATING_PIP_TOP_PX = 38;
const FLOATING_PIP_HEIGHT_PX = 220;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

const LONG_SUBTITLE =
  "超长目标验收说明用于验证周视图在极端长文案与英文标识符混合场景下绝不会撑爆单列宽度导致其余日期被挤出视口外_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";

function buildTrack13Dataset(todayKey: string, nowTs: number): TaskCard[] {
  const yesterdayKey = addDaysToDateKey(todayKey, -1);
  const tomorrowKey = addDaysToDateKey(todayKey, 1);

  return [
    // 1. Structured daily assistant routine
    {
      id: "asst-morning-news",
      title: "晨报：刷推特 + linux.do 热帖",
      goal: "每天早上抓取推特 AI 热点与 linux.do 精华帖并汇总",
      dateKey: todayKey,
      scheduledTime: "08:30",
      triggerAt: nowTs + 3_600_000,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["08:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "从助理",
      createdAt: nowTs - 600_000,
      updatedAt: nowTs - 100_000,
    },
    // 2. Legacy side-schedule-v1 recurring task WITHOUT recurrence or executor field!
    {
      id: "side-evening-news",
      title: "晚报：刷推特 + linux.do 热帖",
      goal: "每晚整理当日社区热门讨论与关键技术动态",
      dateKey: todayKey,
      scheduledTime: "21:00",
      triggerAt: nowTs + 7_200_000,
      triggerAssistant: true,
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "从助理",
      trace: {
        messages: [
          {
            id: `side-schedule-v1:nonce001:480:${nowTs + 7_200_000}:0 21 * * *:proofabc`,
            role: "assistant",
            text: "已建立定时 每天晚上9点",
            ts: nowTs - 500_000,
          },
        ],
      },
      createdAt: nowTs - 550_000,
      updatedAt: nowTs - 90_000,
    },
    // 3. Preset daily memory digest
    {
      id: "preset-daily-memory",
      title: "每日记忆整理",
      goal: "每晚复盘当天核心决策与项目进展",
      dateKey: todayKey,
      scheduledTime: "22:30",
      triggerAt: nowTs + 10_800_000,
      triggerAssistant: true,
      recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      createdAt: nowTs - 500_000,
      updatedAt: nowTs - 80_000,
    },
    // 4. Manual single-point scheduled task with triggerAssistant: true (no explicit executor) -> assistant!
    {
      id: "manual-auto-ci",
      title: "手动定时巡检 CI 状态",
      goal: "到点由助理自动检查发布流水线状态",
      dateKey: todayKey,
      scheduledTime: "11:00",
      triggerAt: nowTs + 5_400_000,
      triggerAssistant: true,
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 480_000,
      updatedAt: nowTs - 70_000,
    },
    // 5. Legacy production human work-block range (T24: executor undefined + triggerAssistant: true + HH:MM-HH:MM) -> HUMAN!
    {
      id: "human-t24",
      title: "T24 Tier1进度与防盗链",
      goal: "下午 14:00-16:00 核对 Tier1 CDN 防盗链鉴权逻辑",
      dateKey: todayKey,
      scheduledTime: "14:00-16:00",
      triggerAssistant: true,
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 400_000,
      updatedAt: nowTs - 60_000,
    },
    // 6. Legacy production human work-block range (T19) -> HUMAN!
    {
      id: "human-t19",
      title: "T19 网关回源限流方案评审",
      goal: "上午评审回源限流阈值与熔断降级路径",
      dateKey: todayKey,
      scheduledTime: "09:30-11:30",
      triggerAssistant: true,
      status: "todo",
      priority: "p1",
      source: "hrp",
      createdAt: nowTs - 350_000,
      updatedAt: nowTs - 50_000,
    },
    // 7. Group-extracted human follow-up with [群提取·P1] prefix, raw feishu-group:oc_demo ref & 120-char subtitle to stress Week View width!
    {
      id: "side-group-release",
      title: "[群提取·P1] 核对飞书研发群发版窗口",
      goal: LONG_SUBTITLE,
      dateKey: todayKey,
      status: "todo",
      priority: "p1",
      source: "assistant",
      sourceRef: "feishu-group:oc_demo",
      createdAt: nowTs - 300_000,
      updatedAt: nowTs - 40_000,
    },
    // 8. Overdue human task (yesterday)
    {
      id: "human-overdue-t01",
      title: "T01 昨日遗留压测报告归档",
      goal: "整理压测数据并同步研发群",
      dateKey: yesterdayKey,
      status: "todo",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 900_000,
      updatedAt: nowTs - 800_000,
    },
    // 9. Today completed human task
    {
      id: "human-done-today",
      title: "核对移动端发版清单",
      dateKey: todayKey,
      status: "done",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 700_000,
      updatedAt: nowTs - 20_000,
    },
    // 10. Tomorrow human task (for Tomorrow Preview in Today Focus View)
    {
      id: "human-tomorrow-sync",
      title: "明日接口联调与灰度发布",
      dateKey: tomorrowKey,
      scheduledTime: "10:00-11:00",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 250_000,
      updatedAt: nowTs - 30_000,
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-t13-cdp-"));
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

describe("P0 Track 13 Desktop: Executor Distinction, Focus View & Calendar UI Polish", () => {
  test("pure helpers separate legacy T24/T19 human ranges vs legacy side-schedule-v1 & manual triggerAssistant tasks, strip [群提取·P1] display prefix, and sort Focus lane P0->P1->time->P2", () => {
    const todayKey = "2026-12-21";
    const dataset = buildTrack13Dataset(todayKey, Date.parse("2026-12-21T08:00:00+08:00"));
    const byId = new Map(dataset.map((t) => [t.id, t]));

    assert.equal(resolveTaskExecutor(byId.get("asst-morning-news")!), "assistant");
    assert.equal(resolveTaskExecutor(byId.get("side-evening-news")!), "assistant");
    assert.equal(classifyTaskCategory(byId.get("side-evening-news")!), "routine");
    assert.equal(formatTaskRecurrenceBadge(byId.get("side-evening-news")!), "每天 21:00 · 自动执行");
    assert.equal(resolveTaskExecutor(byId.get("preset-daily-memory")!), "assistant");
    assert.equal(resolveTaskExecutor(byId.get("manual-auto-ci")!), "assistant");
    assert.equal(classifyTaskCategory(byId.get("manual-auto-ci")!), "routine");

    // Legacy T24 (14:00-16:00) & T19 (09:30-11:30) with triggerAssistant: true stay HUMAN
    assert.equal(resolveTaskExecutor(byId.get("human-t24")!), "human");
    assert.equal(classifyTaskCategory(byId.get("human-t24")!), "mine");
    assert.equal(resolveTaskExecutor(byId.get("human-t19")!), "human");
    assert.equal(classifyTaskCategory(byId.get("human-t19")!), "mine");

    // Group-extracted human follow-up stays human + displays cleanly without [群提取·P1] or raw feishu-group:oc_demo (P1-1)
    const grp = byId.get("side-group-release")!;
    assert.equal(resolveTaskExecutor(grp), "human");
    assert.equal(classifyTaskCategory(grp), "group");
    assert.equal(formatTaskDisplayTitle(grp), "核对飞书研发群发版窗口");
    assert.equal(grp.title, "[群提取·P1] 核对飞书研发群发版窗口", "stored title must never be mutated");
    assert.equal(formatTaskSourceBadge(grp, "助理创建"), "群聊提炼");
    for (const rawRef of [
      "feishu-group:oc_demo",
      "wechat-group:wx_12345",
      "wecom-group:ww_abc",
      "dingtalk-group:cid_999",
      "qq-group:123456789",
      "feishu:oc_8b8af759f4cc938adf2dd28f0ee2166b",
      "group:100200300",
    ]) {
      assert.equal(
        formatTaskSourceBadge({ title: "[群提取·P1] 测试", source: "assistant", sourceRef: rawRef }, "助理创建"),
        "群聊提炼",
        `raw group ref "${rawRef}" must sanitize to 群聊提炼`,
      );
    }
    assert.equal(
      formatTaskSourceBadge({ title: "同步发版", source: "assistant", sourceRef: "feishu:研发群" }, "助理创建"),
      "飞书 · 研发群",
    );

    // P0-3 & P1-3 Desktop Store regressions:
    // 1) Editing legacy T24 (14:00-16:00, triggerAssistant: true) -> "14:00" locks executor="human" & triggerAssistant=false
    // 2) Programmatic createTaskCard / updateTaskCard NEVER persist contradictory { executor: "human", triggerAssistant: true }
    taskBoardStore.resetForTest({ tasks: [byId.get("human-t24")!], feeds: [] });
    try {
      const editedT24 = updateTaskCard("human-t24", { scheduledTime: "14:00" })!;
      assert.equal(editedT24.scheduledTime, "14:00");
      assert.equal(editedT24.executor, "human");
      assert.equal(editedT24.triggerAssistant, false);
      assert.equal(resolveTaskExecutor(editedT24), "human");

      const createdHuman = createTaskCard({
        title: "本人手动提醒不可唤醒助理",
        dateKey: todayKey,
        scheduledTime: "15:00",
        executor: "human",
        triggerAssistant: true,
      });
      assert.equal(createdHuman.executor, "human");
      assert.equal(createdHuman.triggerAssistant, false);

      const patchedContradiction = updateTaskCard(createdHuman.id, { triggerAssistant: true })!;
      assert.equal(patchedContradiction.executor, "human");
      assert.equal(patchedContradiction.triggerAssistant, false);
    } finally {
      taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    }

    // Focus human sort strictly obeys P0 -> P1 -> time -> P2
    const p2Timed: TaskCard = {
      id: "h-p2-timed",
      title: "P2 下午核对",
      dateKey: todayKey,
      scheduledTime: "13:00",
      status: "todo",
      priority: "p2",
      source: "manual",
      createdAt: 100,
      updatedAt: 100,
    };
    const p2Untimed: TaskCard = {
      id: "h-p2-untimed",
      title: "P2 整理文档",
      dateKey: todayKey,
      status: "todo",
      priority: "p2",
      source: "manual",
      createdAt: 200,
      updatedAt: 200,
    };
    const sorted = sortFocusHumanTasks([p2Untimed, byId.get("side-group-release")!, p2Timed, byId.get("human-t19")!, byId.get("human-t24")!]);
    assert.deepEqual(
      sorted.map((t) => t.id),
      ["human-t24", "human-t19", "side-group-release", "h-p2-timed", "h-p2-untimed"],
    );
  });

  test("Real Headless Chrome: Focus / Month / Week / Agenda views, executor ownership, UI geometry, checkbox alignment, Week column bounds & unified executor toggle (Light+Dark, Wide+Narrow)", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-t13-vite-"));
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
    const dataset = buildTrack13Dataset(todayKey, nowTs);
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

    const demoOwnerKey = JSON.stringify(["demo://local", "demo-t13-viewer"]);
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
        deviceId: "demo-t13-viewer",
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

    const verifyGeometryAndCards = async (label: string, extraPipSelectors: readonly string[] = []) => {
      const audit = await browser!.eval<{
        railCount: number;
        alignmentViolations: string[];
        presetLeak: boolean;
        rawGroupLeak: boolean;
        pipFailures: string[];
      }>(`(() => {
        const root = document.querySelector('[data-testid="task-board-view"]');
        const railCount = root ? root.querySelectorAll(".tb-item-rail").length : -1;
        const text = root?.textContent || "";
        const presetLeak = text.includes("preset:");
        const rawGroupLeak = text.includes("feishu-group:") || text.includes("oc_demo");
        const alignmentViolations = [];
        for (const card of root?.querySelectorAll('[data-testid="task-board-card"]') || []) {
          const check = card.querySelector(".tb-check-btn");
          const title = card.querySelector(".tb-day-item-title");
          if (!(check instanceof HTMLElement) || !(title instanceof HTMLElement)) continue;
          const cr = check.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          if (cr.width === 0 || tr.width === 0) continue;
          const delta = Math.abs((cr.top + cr.height / 2) - (tr.top + tr.height / 2));
          if (delta > ${MAX_CHECKBOX_TITLE_DELTA_PX}) {
            alignmentViolations.push(card.getAttribute("data-task-id") + ":delta=" + delta.toFixed(1));
          }
        }
        const pipProbe = document.createElement("div");
        pipProbe.setAttribute("data-testid", "qa-pip-probe-t13");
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
        const pipFailures = [];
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
            '[data-testid="task-filter-group"]',
            ...${JSON.stringify(extraPipSelectors)},
          ];
          for (const sel of selectors) {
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
            const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!topEl || (topEl !== el && !el.contains(topEl) && !topEl.contains(el))) {
              pipFailures.push(sel + ":occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null"));
            }
          }
        } finally {
          pipProbe.remove();
        }
        return { railCount, alignmentViolations, presetLeak, rawGroupLeak, pipFailures };
      })()`);
      assert.equal(audit.railCount, 0, `${label}: clunky .tb-item-rail must not exist`);
      assert.deepEqual(audit.alignmentViolations, [], `${label}: checkbox must align vertically with title`);
      assert.equal(audit.presetLeak, false, `${label}: zero raw preset: leakage`);
      assert.equal(audit.rawGroupLeak, false, `${label}: zero raw feishu-group:/oc_demo leakage`);
      assert.deepEqual(audit.pipFailures, [], `${label}: zero clipping or PiP occlusion`);
    };

    const runMatrixPass = async (theme: "light" | "dark", vp: { width: number; height: number }, runInteractions: boolean) => {
      const tag = `${theme} ${vp.width}x${vp.height}`;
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
        `open TaskBoardView (${tag})`,
      );
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-month-cell-${todayKey}"]'))`,
        `month view loaded (${tag})`,
      );
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      // 1. Month view audit: wide side panel (>= 380px at 1440w), clean human pills vs 助理定时 4 chip, clean [群提取·P1] title
      const monthAudit = await browser!.eval<{
        sideWidth: number;
        routineChipText: string | null;
        focusStripText: string;
        t24Executor: string | null;
        t24HasAssistantBadge: boolean;
        t24TimeText: string | null;
        eveningHasAssistantBadge: boolean;
        eveningRecText: string | null;
        morningHasAssistantBadge: boolean;
        memoryHasAssistantBadge: boolean;
        manualCiHasAssistantBadge: boolean;
        groupCardTitle: string;
        groupCardText: string;
      }>(`(() => {
        const side = document.querySelector(".tb-month-side");
        const chip = document.querySelector('[data-testid="task-month-cell-routine-${todayKey}"]');
        const strip = document.querySelector('[data-testid="task-side-focus-strip"]');
        const card = (id) => document.querySelector('[data-testid="task-board-card"][data-task-id="' + id + '"]');
        const t24 = card("human-t24");
        const evening = card("side-evening-news");
        const morning = card("asst-morning-news");
        const memory = card("preset-daily-memory");
        const manualCi = card("manual-auto-ci");
        const grp = card("side-group-release");
        return {
          sideWidth: side ? side.getBoundingClientRect().width : 0,
          routineChipText: chip ? (chip.textContent || "").trim() : null,
          focusStripText: (strip?.textContent || "").trim(),
          t24Executor: t24?.getAttribute("data-executor") || null,
          t24HasAssistantBadge: Boolean(t24?.querySelector('[data-testid="task-card-executor-badge"]')),
          t24TimeText: (t24?.querySelector('[data-testid="task-card-schedule-pill"]')?.textContent || "").trim() || null,
          eveningHasAssistantBadge: Boolean(evening?.querySelector('[data-testid="task-card-executor-badge"]')),
          eveningRecText: (evening?.querySelector('[data-testid="task-card-recurrence-badge"]')?.textContent || "").trim() || null,
          morningHasAssistantBadge: Boolean(morning?.querySelector('[data-testid="task-card-executor-badge"]')),
          memoryHasAssistantBadge: Boolean(memory?.querySelector('[data-testid="task-card-executor-badge"]')),
          manualCiHasAssistantBadge: Boolean(manualCi?.querySelector('[data-testid="task-card-executor-badge"]')),
          groupCardTitle: (grp?.querySelector('[data-testid="task-card-title-side-group-release"]')?.textContent || "").trim(),
          groupCardText: (grp?.textContent || "").trim(),
        };
      })()`);
      if (vp.width >= 1440) {
        assert.ok(monthAudit.sideWidth >= MIN_WIDE_SIDE_PANEL_WIDTH_PX, `${tag}: wide side panel must be >= 380px, got ${monthAudit.sideWidth}`);
      }
      assert.equal(monthAudit.routineChipText, "助理定时 4", `${tag}: month cell must fold all 4 assistant scheduled tasks`);
      assert.match(monthAudit.focusStripText, /我来做\s*3/);
      assert.match(monthAudit.focusStripText, /助理定时\s*4/);
      assert.equal(monthAudit.t24Executor, "human");
      assert.equal(monthAudit.t24HasAssistantBadge, false, `${tag}: T24 human task must NOT show assistant badge`);
      assert.equal(monthAudit.t24TimeText, "14:00-16:00", `${tag}: T24 must show calm 14:00-16:00 clock chip without · 小羊`);
      assert.equal(monthAudit.eveningHasAssistantBadge, true, `${tag}: legacy side-schedule-v1 晚报 must show 助理定时 badge`);
      assert.equal(monthAudit.eveningRecText, "每天 21:00 · 自动执行");
      assert.equal(monthAudit.morningHasAssistantBadge, true);
      assert.equal(monthAudit.memoryHasAssistantBadge, true);
      assert.equal(monthAudit.manualCiHasAssistantBadge, true, `${tag}: manual single-point triggerAssistant=true must show 助理定时 badge`);
      assert.equal(monthAudit.groupCardTitle, "核对飞书研发群发版窗口", `${tag}: [群提取·P1] prefix must be stripped in display`);
      assert.equal(monthAudit.groupCardText.includes("群聊提炼"), true, `${tag}: feishu-group:oc_demo must render as 群聊提炼`);
      assert.equal(monthAudit.groupCardText.includes("feishu-group:"), false);
      assert.equal(monthAudit.groupCardText.includes("oc_demo"), false);
      await verifyGeometryAndCards(`${tag} Month`);

      // 2. Week view audit: ALL columns strictly bounded (<= 340px, ZERO ~1000px blowout even with 120-char subtitle!)
      await browser!.eval(`document.querySelector('[data-testid="task-board-view-week"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-week-layout"]'))`, `week layout (${tag})`);
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const weekAudit = await browser!.eval<{ colWidths: number[]; maxColWidth: number }>(`(() => {
        const cols = [...document.querySelectorAll(".tb-col")];
        const colWidths = cols.map((c) => Math.round(c.getBoundingClientRect().width));
        return { colWidths, maxColWidth: Math.max(0, ...colWidths) };
      })()`);
      assert.ok(weekAudit.colWidths.length >= 7, `${tag}: week view must render backlog + 7 day columns`);
      assert.ok(
        weekAudit.maxColWidth <= MAX_WEEK_COL_WIDTH_PX,
        `${tag}: Week View column blew out to ${weekAudit.maxColWidth}px (widths=${JSON.stringify(weekAudit.colWidths)})`,
      );
      await verifyGeometryAndCards(`${tag} Week`);

      // 3. Agenda view audit
      await browser!.eval(`document.querySelector('[data-testid="task-board-view-agenda"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-agenda-view"]'))`, `agenda layout (${tag})`);
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      await verifyGeometryAndCards(`${tag} Agenda`);

      // 4. Today Focus view (`今日聚焦`) audit: strictly disjoint Human vs Assistant lanes + Tomorrow Preview
      await browser!.eval(`document.querySelector('[data-testid="task-board-view-focus"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-focus-view"]'))`, `focus view (${tag})`);
      await browser!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const focusAudit = await browser!.eval<{
        humanIds: string[];
        assistantIds: string[];
        summaryText: string;
        tomorrowText: string;
        hasOverdueBanner: boolean;
        doneToggleText: string;
      }>(`(() => {
        const idsIn = (sel) =>
          [...document.querySelectorAll(sel + ' [data-testid="task-board-card"]')].map(
            (e) => e.getAttribute("data-task-id") || "",
          );
        return {
          humanIds: idsIn('[data-testid="task-focus-human-lane"]'),
          assistantIds: idsIn('[data-testid="task-focus-assistant-lane"]'),
          summaryText: (document.querySelector('[data-testid="task-focus-summary"]')?.textContent || "").trim(),
          tomorrowText: (document.querySelector('[data-testid="task-focus-tomorrow-preview"]')?.textContent || "").trim(),
          hasOverdueBanner: Boolean(document.querySelector('[data-testid="task-focus-overdue-banner"]')),
          doneToggleText: (document.querySelector('[data-testid="task-focus-done-toggle"]')?.textContent || "").trim(),
        };
      })()`);
      assert.deepEqual(
        focusAudit.humanIds,
        ["human-t24", "human-t19", "side-group-release"],
        `${tag}: focus human lane must contain ONLY today's pending human tasks in P0->P1->time->P2 order`,
      );
      assert.equal(focusAudit.assistantIds.length, 4, `${tag}: focus assistant lane must contain all 4 assistant tasks`);
      for (const expectedAsstId of ["asst-morning-news", "side-evening-news", "preset-daily-memory", "manual-auto-ci"]) {
        assert.equal(focusAudit.assistantIds.includes(expectedAsstId), true, `${tag}: missing ${expectedAsstId} in assistant lane`);
      }
      assert.equal(focusAudit.hasOverdueBanner, true, `${tag}: overdue human task must trigger postpone banner`);
      assert.match(focusAudit.summaryText, /我今日待办\s*3\s*项/);
      assert.match(focusAudit.summaryText, /助理定时\s*4\s*项/);
      assert.match(focusAudit.tomorrowText, /明日接口联调与灰度发布/);
      assert.match(focusAudit.doneToggleText, /今日已完成\s*1/);
      // P0-2: Verify ALL Focus hero controls + assistant lane header have ZERO 352x220 PiP occlusion!
      await verifyGeometryAndCards(`${tag} Focus`, [
        '[data-testid="task-focus-progress"]',
        '[data-testid="task-focus-quick-input"]',
        '[data-testid="task-focus-quick-submit"]',
        '[data-testid="task-focus-new-detail-btn"]',
        '[data-testid="task-focus-postpone-overdue"]',
        '[data-testid="task-focus-assistant-lane"] .tb-focus-lane-head',
      ]);

      if (!runInteractions) return;

      // 4b. P0-1: Top filter pills & 隐藏已完成 MUST drive real visible changes inside 今日聚焦!
      await browser!.eval(`document.querySelector('[data-testid="task-filter-group"]').click()`);
      await browser!.waitUntil<boolean>(
        `(() => {
          const ids = [...document.querySelectorAll('[data-testid="task-focus-human-lane"] [data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id"));
          return ids.length === 1 && ids[0] === "side-group-release" && !document.querySelector('[data-testid="task-focus-assistant-lane"]');
        })()`,
        "P0-1: 群聊提炼 filter isolates group-extracted items in Focus view",
      );

      await browser!.eval(`document.querySelector('[data-testid="task-filter-mine"]').click()`);
      await browser!.waitUntil<boolean>(
        `(() => {
          const ids = [...document.querySelectorAll('[data-testid="task-focus-human-lane"] [data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id"));
          return ids.length === 2 && ids.includes("human-t24") && ids.includes("human-t19") && !ids.includes("side-group-release") && !document.querySelector('[data-testid="task-focus-assistant-lane"]');
        })()`,
        "P0-1: 我来做 filter isolates non-group human items & hides assistant lane in Focus view",
      );

      await browser!.eval(`document.querySelector('[data-testid="task-filter-routine"]').click()`);
      await browser!.waitUntil<boolean>(
        `(() => {
          const asstIds = [...document.querySelectorAll('[data-testid="task-focus-assistant-lane"] [data-testid="task-board-card"]')].map((e) => e.getAttribute("data-task-id"));
          return !document.querySelector('[data-testid="task-focus-human-lane"]') && asstIds.length === 4;
        })()`,
        "P0-1: 助理定时 filter isolates assistant routine lane in Focus view",
      );

      await browser!.eval(`document.querySelector('[data-testid="task-filter-all"]').click()`);
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-focus-human-lane"]')) && Boolean(document.querySelector('[data-testid="task-focus-assistant-lane"]'))`,
        "P0-1: 全部 filter restores both lanes in Focus view",
      );

      // Toggle 隐藏已完成 OFF -> today's completed human card mounts visibly; toggle ON -> unmounts cleanly
      assert.equal(
        await browser!.eval<boolean>(`Boolean(document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-done-today"]'))`),
        false,
        "P0-1: hideDone=true keeps today done card collapsed",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-filter-hide-done"]').click()`);
      await browser!.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-done-today"]'))`,
        "P0-1: toggling 隐藏已完成 OFF reveals human-done-today in Focus view",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-filter-hide-done"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-done-today"]')`,
        "P0-1: toggling 隐藏已完成 ON collapses human-done-today in Focus view",
      );

      // 5. Interactive Focus actions: 1-click postpone overdue + quick-add + 1-click move to tomorrow
      await browser!.eval(`document.querySelector('[data-testid="task-focus-postpone-overdue"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-focus-overdue-banner"]') && Boolean(document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-overdue-t01"]'))`,
        "postpone overdue moved T01 into today human lane",
      );

      // Quick-add today human task
      await browser!.eval(`(() => {
        const input = document.querySelector('[data-testid="task-focus-quick-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "专注完成接口文档评审");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await browser!.eval(`document.querySelector('[data-testid="task-focus-quick-submit"]').click()`);
      await browser!.waitUntil<boolean>(
        `(document.querySelector('[data-testid="task-focus-human-lane"]')?.textContent || "").includes("专注完成接口文档评审")`,
        "quick-add inserted new human task into focus human lane",
      );

      // 1-click 改到明天 on human-t19
      await browser!.eval(`document.querySelector('[data-testid="task-focus-tomorrow-human-t19"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-t19"]') && (document.querySelector('[data-testid="task-focus-tomorrow-preview"]')?.textContent || "").includes("T19 网关回源限流方案评审")`,
        "1-click 改到明天 moved T19 into tomorrow preview",
      );

      // 6. Unified Executor Toggle (Detail Drawer): T24 human -> assistant -> human with ZERO dual-switch conflict!
      await browser!.eval(`document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-t24"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-detail-drawer"]'))`, "T24 detail drawer opened");
      const beforeFlip = await browser!.eval<{ humanPressed: string | null; hasWakeSwitch: boolean; hasHumanHint: boolean }>(`(() => ({
        humanPressed: document.querySelector('[data-testid="task-detail-executor-human"]')?.getAttribute("aria-pressed") || null,
        hasWakeSwitch: Boolean(document.querySelector('[data-testid="task-detail-trigger-switch"]')),
        hasHumanHint: Boolean(document.querySelector('[data-testid="task-detail-human-hint"]')),
      }))()`);
      assert.equal(beforeFlip.humanPressed, "true");
      assert.equal(beforeFlip.hasWakeSwitch, false, "human mode must NOT render competing wake switch");
      assert.equal(beforeFlip.hasHumanHint, true);

      // P0-3 in Real Chrome: editing legacy T24 scheduledTime (14:00-16:00 -> 14:00) keeps T24 human!
      await browser!.eval(`(() => {
        const input = document.querySelector('[data-testid="task-detail-schedule-row"] .tb-time-custom-row input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "14:00");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await browser!.waitUntil<boolean>(
        `document.querySelector('[data-testid="task-detail-executor-human"]')?.getAttribute("aria-pressed") === "true" && !document.querySelector('[data-testid="task-detail-trigger-switch"]') && Boolean(document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-t24"]'))`,
        "P0-3: editing legacy T24 from 14:00-16:00 to 14:00 keeps T24 in human lane without arming assistant",
      );

      // Flip T24 to 助理自动做
      await browser!.eval(`document.querySelector('[data-testid="task-detail-executor-assistant"]').click()`);
      await browser!.waitUntil<boolean>(
        `document.querySelector('[data-testid="task-detail-executor-assistant"]')?.getAttribute("aria-pressed") === "true" && document.querySelector('[data-testid="task-detail-trigger-switch"]')?.getAttribute("aria-checked") === "true"`,
        "flipping T24 to assistant arms unified trigger switch",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-detail-drawer"]') && Boolean(document.querySelector('[data-testid="task-focus-assistant-lane"] [data-task-id="human-t24"]'))`,
        "T24 immediately moved into assistant lane",
      );

      // Flip T24 back to 我来做 -> triggerAssistant disarms and T24 returns to human lane
      await browser!.eval(`document.querySelector('[data-testid="task-focus-assistant-lane"] [data-task-id="human-t24"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-detail-drawer"]'))`, "T24 reopened");
      await browser!.eval(`document.querySelector('[data-testid="task-detail-executor-human"]').click()`);
      await browser!.waitUntil<boolean>(
        `document.querySelector('[data-testid="task-detail-executor-human"]')?.getAttribute("aria-pressed") === "true" && !document.querySelector('[data-testid="task-detail-trigger-switch"]')`,
        "flipping T24 back to human disarms wake and removes competing switch",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-detail-drawer"]') && Boolean(document.querySelector('[data-testid="task-focus-human-lane"] [data-task-id="human-t24"]'))`,
        "T24 returned cleanly to human lane",
      );

      // 7. Create Modal unified executor toggle: default 我来做 (no wake switch) -> 助理自动做 (arms wake) -> 我来做 (disarms)
      await browser!.eval(`document.querySelector('[data-testid="task-board-new-btn"]').click()`);
      await browser!.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="task-create-modal"]'))`, "create modal opened");
      assert.equal(
        await browser!.eval<boolean>(`Boolean(document.querySelector('[data-testid="task-create-trigger-switch"]'))`),
        false,
        "create modal default 我来做 must NOT show competing wake switch",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-create-executor-assistant"]').click()`);
      await browser!.waitUntil<boolean>(
        `document.querySelector('[data-testid="task-create-trigger-switch"]')?.getAttribute("aria-checked") === "true"`,
        "create modal 助理自动做 enables time & arms unified wake switch",
      );
      await browser!.eval(`document.querySelector('[data-testid="task-create-executor-human"]').click()`);
      await browser!.waitUntil<boolean>(
        `!document.querySelector('[data-testid="task-create-trigger-switch"]')`,
        "switching back to 我来做 hides competing wake switch",
      );
    };

    await runMatrixPass("light", WIDE_VIEWPORT, true);
    await runMatrixPass("dark", WIDE_VIEWPORT, false);
    await runMatrixPass("light", NARROW_VIEWPORT, false);
    await runMatrixPass("dark", NARROW_VIEWPORT, false);

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
