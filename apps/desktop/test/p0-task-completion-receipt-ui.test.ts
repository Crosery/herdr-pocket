/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (v0.3.46-beta.2 Track 10):
 * - Compiles and mounts the REAL `<TaskDetailDrawer />` React component + real `taskBoardStore`
 *   and real Desktop stylesheets (`tokens.css`, `app.css`, `task-board.css`) in Headless Chrome
 * - Verifies:
 *   1. `done` state renders「完成回执」with source computer/session/summary, and deduplicates
 *      identical executionResult / timeline messages (summary appears ONCE, not triple-stacked!)
 *   2. Missing `deviceName` falls back cleanly to「在线会话」; very long summary wraps without horizontal clip
 *   3. Clicking「重新打开」clears `trace.completionReceipt` in `taskBoardStore` AND immediately hides
 *      `[data-testid="task-detail-completion-receipt"]` from DOM (zero false-green residue)
 *   4. UI fail-safe gate hides completion receipt whenever `task.status !== "done"` even if
 *      a stale `trace.completionReceipt` object is still attached
 *   5. Light + Dark themes and wide (1280x800) + narrow (640x760) viewports:
 *      zero clipping, zero `elementFromPoint` occlusion, zero console/page errors
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 15;
const RM_RETRY_DELAY_MS = 100;

const HARNESS_HTML_PATH = "/__p0_task_receipt_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_task_receipt_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_task_receipt_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>TaskDetailDrawer Receipt Acceptance</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/task-board.css";
import { ToastProvider } from "./components/PocketUI";
import { TaskDetailDrawer } from "./components/taskboard/TaskDetailDrawer";
import {
  createTaskCard,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
} from "./lib/taskBoardStore";
import { createDetailDraft, deriveTaskTraceSyncState } from "./lib/taskSyncUi";

const COMPLETED_AT = Date.parse("2026-12-21T10:30:00+08:00");
const SUMMARY_TEXT = "微信扫码和 4 座桥都修完通过测试发布了";

function HarnessApp() {
  const tasks = taskBoardStore.use((s) => s.tasks);
  const [activeId] = useState<string>(() => {
    const doneTask = createTaskCard({
      title: "补齐五大 IM 扫码与双向运行桥",
      goal: "打通扫码登录与双向运行桥并全绿通过测试",
      notes: "多电脑自动同步验收",
      dateKey: "2026-12-21",
      priority: "p0",
      source: "manual",
      trace: {
        sessionSnapshot: {
          agentKey: "mac/hc:social",
          title: "social-bridge-track",
          harness: "codex",
          deviceId: "mac",
          deviceName: "MacBook",
          capturedAt: COMPLETED_AT,
        },
        completionReceipt: {
          sourceKind: "agent_session",
          deviceId: "mac",
          deviceName: "MacBook",
          agentKey: "mac/hc:social",
          sessionTitle: "social-bridge-track",
          summary: SUMMARY_TEXT,
          matchReason: "semantic(domain_social_im,domain_qr,domain_bridge)",
          completedAt: COMPLETED_AT,
        },
        executionResult: "自动核销 · 来自「MacBook / social-bridge-track」：" + SUMMARY_TEXT,
        messages: [
          {
            id: "tm-receipt-1",
            role: "assistant",
            text: "自动核销 · 来自「MacBook / social-bridge-track」：" + SUMMARY_TEXT,
            ts: COMPLETED_AT,
          },
        ],
      },
    });
    updateTaskCard(doneTask.id, { status: "done" });
    return doneTask.id;
  });

  const [overrideMode, setOverrideMode] = useState<"none" | "stale_todo" | "no_device_long">("none");

  const rawTask: TaskCard | null = useMemo(() => {
    const found = tasks.find((t) => t.id === activeId) ?? null;
    if (!found) return null;
    if (overrideMode === "stale_todo") {
      return {
        ...found,
        status: "todo",
        trace: {
          messages: found.trace?.messages ?? [],
          completionReceipt: {
            sourceKind: "agent_session",
            deviceId: "mac",
            deviceName: "MacBook",
            agentKey: "mac/hc:social",
            sessionTitle: "stale-session",
            summary: "旧回执绝不该在未完成态显示",
            completedAt: COMPLETED_AT,
          },
        },
      };
    }
    if (overrideMode === "no_device_long") {
      const longSummary = "超长完成摘要验证不横溢_" + "abcdefghij0123456789".repeat(8);
      return {
        ...found,
        status: "done",
        trace: {
          messages: [],
          completionReceipt: {
            sourceKind: "agent_session",
            summary: longSummary,
            completedAt: COMPLETED_AT,
          },
        },
      };
    }
    return found;
  }, [tasks, activeId, overrideMode]);

  const draft = useMemo(() => (rawTask ? createDetailDraft(rawTask) : null), [rawTask]);
  const traceUi = useMemo(
    () => (rawTask ? deriveTaskTraceSyncState({ task: rawTask, isDemo: false }) : null),
    [rawTask],
  );

  (window as unknown as Record<string, unknown>).__RECEIPT_HARNESS__ = {
    getTask: () => taskBoardStore.get().tasks.find((t) => t.id === activeId) ?? null,
    setOverrideMode: (next: "none" | "stale_todo" | "no_device_long") => setOverrideMode(next),
    restoreDone: () => {
      setOverrideMode("none");
      updateTaskCard(activeId, {
        status: "done",
        trace: {
          sessionSnapshot: {
            agentKey: "mac/hc:social",
            title: "social-bridge-track",
            harness: "codex",
            deviceId: "mac",
            deviceName: "MacBook",
            capturedAt: COMPLETED_AT,
          },
          completionReceipt: {
            sourceKind: "agent_session",
            deviceId: "mac",
            deviceName: "MacBook",
            agentKey: "mac/hc:social",
            sessionTitle: "social-bridge-track",
            summary: SUMMARY_TEXT,
            completedAt: COMPLETED_AT,
          },
          executionResult: "自动核销 · 来自「MacBook / social-bridge-track」：" + SUMMARY_TEXT,
          messages: [
            {
              id: "tm-receipt-2",
              role: "assistant",
              text: "自动核销 · 来自「MacBook / social-bridge-track」：" + SUMMARY_TEXT,
              ts: COMPLETED_AT,
            },
          ],
        },
      });
    },
  };

  return (
    <ToastProvider>
      <div className="tb-root" style={{ minHeight: "100vh", background: "var(--bg)" }}>
        <TaskDetailDrawer
          task={rawTask}
          todayKey="2026-12-21"
          draft={draft}
          isDemo={false}
          syncBusy={false}
          traceUi={traceUi}
          onlineAgents={[]}
          devicesMap={{}}
          dispatchAgentKey=""
          dispatchBusy={false}
          scheduleBlock={null}
          onClose={() => {}}
          onUpdateTask={(patch) => {
            if (!rawTask) return;
            updateTaskCard(rawTask.id, patch);
          }}
          onReschedule={() => {}}
          onFieldChange={() => {}}
          onAdoptRemoteField={() => {}}
          onSaveEdits={() => true}
          onDiscardDraft={() => {}}
          onDeleteTask={() => {}}
          onOpenAgentSession={() => {}}
          onDispatchAgentChange={() => {}}
          onDispatchHrp={() => {}}
          onResolveConflict={() => {}}
          onManualSync={() => {}}
        />
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function receiptHarnessPlugin(): Plugin {
  return {
    name: "p0-task-receipt-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === HARNESS_HTML_PATH) {
          server
            .transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE) return HARNESS_VIRTUAL_FILE;
      return null;
    },
    load(id) {
      if (id === HARNESS_VIRTUAL_FILE) return HARNESS_TSX;
      return null;
    },
  };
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
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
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
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-cal-receipt-cdp-"));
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

      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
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
    await this.eval(`document.documentElement.dataset.theme = ${JSON.stringify(scheme)};`);
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "readyState complete");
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
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(
      `Timed out waiting for: ${label} (pageErrors=${JSON.stringify(this.pageErrors)} consoleErrors=${JSON.stringify(this.consoleErrors)})`,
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
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    if (this.proc.exitCode === null) {
      const killP = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await killP;
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
    } catch { /* ignore */ }
  }
}

describe("P0 Track 10 Desktop UI: Real <TaskDetailDrawer /> Completion Receipt Display, Deduplication & Reopen Clearing (Real Vite + Chrome)", () => {
  test("displays deduplicated completion receipt in done state, handles missing deviceName + long summary, clears & hides immediately on reopen, enforces UI non-done guard, and passes Light/Dark + wide/narrow zero-clip/zero-occlusion checks", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-cal-receipt-vite-"));
    const vitePort = await reserveLoopbackPort();
    let vite: ViteDevServer | undefined;
    let browser: HeadlessCdpSession | undefined;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir,
        logLevel: "silent",
        server: {
          host: "127.0.0.1",
          port: vitePort,
          strictPort: true,
        },
        plugins: [receiptHarnessPlugin()],
      });
      await vite.listen();

      browser = await HeadlessCdpSession.launch(chromeBin);
      await browser.setViewport(1280, 800);
      await browser.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
      await browser.waitUntil(
        `Boolean(document.querySelector('[data-testid="task-detail-completion-receipt"]'))`,
        "TaskDetailDrawer completion receipt rendered",
      );

      // 1) Verify Light + Dark themes across wide (1280x800) & narrow (640x760) viewports:
      //    receipt text, deduplication (appears ONCE, not triple-stacked!), zero clipping, unoccluded controls.
      for (const scheme of ["light", "dark"] as const) {
        await browser.setColorScheme(scheme);
        for (const [vw, vh] of [
          [1280, 800],
          [640, 760],
        ] as const) {
          await browser.setViewport(vw, vh);
          const audit = await browser.eval<{
            receiptText: string;
            summaryOccurrences: number;
            hasDuplicateResultCard: boolean;
            hasDuplicateTimeline: boolean;
            receiptClipped: boolean;
            statusTodoHitOk: boolean;
            reopenBtnHitOk: boolean;
            reopenBtnClipped: boolean;
          }>(`(() => {
            const receipt = document.querySelector('[data-testid="task-detail-completion-receipt"]');
            const todoBtn = document.querySelector('[data-testid="task-detail-status-todo"]');
            const reopenBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("重新打开"));
            if (!(receipt instanceof HTMLElement) || !(todoBtn instanceof HTMLElement) || !(reopenBtn instanceof HTMLElement)) {
              return { receiptText: "", summaryOccurrences: 0, hasDuplicateResultCard: true, hasDuplicateTimeline: true, receiptClipped: true, statusTodoHitOk: false, reopenBtnHitOk: false, reopenBtnClipped: true };
            }
            const bodyText = document.body.textContent || "";
            const needle = "微信扫码和 4 座桥都修完通过测试发布了";
            const summaryOccurrences = bodyText.split(needle).length - 1;
            const hasDuplicateResultCard = document.querySelector('[data-testid="task-detail-result-rendered"]') !== null;
            const hasDuplicateTimeline = document.querySelector('[data-testid="task-detail-trace-timeline"]') !== null;
            receipt.scrollIntoView({ block: "nearest" });
            const rr = receipt.getBoundingClientRect();
            const receiptClipped = rr.left < 0 || rr.right > window.innerWidth + 1 || rr.width < 40;
            const checkHit = (el) => {
              el.scrollIntoView({ block: "nearest" });
              const r = el.getBoundingClientRect();
              const clipped = r.left < 0 || r.top < 0 || r.right > window.innerWidth + 1 || r.bottom > window.innerHeight + 1;
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return { clipped, ok: !clipped && Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el))) };
            };
            const todoCheck = checkHit(todoBtn);
            const reopenCheck = checkHit(reopenBtn);
            return {
              receiptText: receipt.textContent || "",
              summaryOccurrences,
              hasDuplicateResultCard,
              hasDuplicateTimeline,
              receiptClipped,
              statusTodoHitOk: todoCheck.ok,
              reopenBtnHitOk: reopenCheck.ok,
              reopenBtnClipped: reopenCheck.clipped,
            };
          })()`);

          assert.match(audit.receiptText, /完成回执/, `${scheme} ${vw}x${vh}: missing 完成回执 heading`);
          assert.match(audit.receiptText, /MacBook \/ social-bridge-track/, `${scheme} ${vw}x${vh}: missing source computer/session`);
          assert.match(audit.receiptText, /微信扫码和 4 座桥都修完通过测试发布了/, `${scheme} ${vw}x${vh}: missing summary`);
          assert.equal(audit.summaryOccurrences, 1, `${scheme} ${vw}x${vh}: P1-4 receipt summary must appear ONCE, not triple-stacked`);
          assert.equal(audit.hasDuplicateResultCard, false, `${scheme} ${vw}x${vh}: duplicate executionResult card must be suppressed`);
          assert.equal(audit.hasDuplicateTimeline, false, `${scheme} ${vw}x${vh}: duplicate timeline entry must be suppressed`);
          assert.equal(audit.receiptClipped, false, `${scheme} ${vw}x${vh}: receipt card clipped horizontally`);
          assert.equal(audit.statusTodoHitOk, true, `${scheme} ${vw}x${vh}: status todo button occluded/clipped`);
          assert.equal(audit.reopenBtnClipped, false, `${scheme} ${vw}x${vh}: reopen button clipped`);
          assert.equal(audit.reopenBtnHitOk, true, `${scheme} ${vw}x${vh}: reopen button occluded`);
        }
      }

      // 2) Missing deviceName + very long summary on narrow viewport (640x760): fallback label「在线会话」& 0 horizontal overflow!
      await browser.setViewport(640, 760);
      await browser.eval(`window.__RECEIPT_HARNESS__.setOverrideMode("no_device_long")`);
      await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const longAudit = await browser.eval<{ text: string; overflow: boolean }>(`(() => {
        const el = document.querySelector('[data-testid="task-detail-completion-receipt"]');
        if (!(el instanceof HTMLElement)) return { text: "", overflow: true };
        el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent || "",
          overflow: el.scrollWidth > el.clientWidth + 2 || r.right > window.innerWidth + 1,
        };
      })()`);
      assert.match(longAudit.text, /来源：在线会话/);
      assert.equal(longAudit.overflow, false, "long unspaced summary must wrap without horizontal overflow");

      // Restore normal done mode, then click real「重新打开」button!
      await browser.eval(`window.__RECEIPT_HARNESS__.restoreDone()`);
      await browser.setViewport(1280, 800);
      await browser.waitUntil(
        `Boolean(document.querySelector('[data-testid="task-detail-completion-receipt"]'))`,
        "normal receipt restored",
      );
      await browser.eval(`(() => {
        const reopenBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("重新打开"));
        if (!(reopenBtn instanceof HTMLElement)) throw new Error("missing reopen button");
        reopenBtn.click();
      })()`);
      await browser.waitUntil(
        `document.querySelector('[data-testid="task-detail-completion-receipt"]') === null`,
        "completion receipt disappears immediately after reopen",
      );

      const afterReopen = await browser.eval<{
        status: string;
        hasReceiptInStore: boolean;
        toggleLabel: string;
      }>(`(() => {
        const task = window.__RECEIPT_HARNESS__.getTask();
        const toggleBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("标记完成"));
        return {
          status: task?.status ?? "",
          hasReceiptInStore: Boolean(task?.trace?.completionReceipt),
          toggleLabel: toggleBtn?.textContent?.trim() ?? "",
        };
      })()`);
      assert.equal(afterReopen.status, "todo");
      assert.equal(afterReopen.hasReceiptInStore, false, "taskBoardStore.updateTaskCard must clear stale completionReceipt on reopen");
      assert.match(afterReopen.toggleLabel, /标记完成/);

      // 3) UI fail-safe: even if a non-done task carries a stale completionReceipt object, UI MUST hide it!
      await browser.eval(`window.__RECEIPT_HARNESS__.setOverrideMode("stale_todo")`);
      await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const staleVisible = await browser.eval<boolean>(
        `document.querySelector('[data-testid="task-detail-completion-receipt"]') !== null`,
      );
      assert.equal(staleVisible, false, "UI render gate must never display completionReceipt when task.status !== done");

      // 4) Re-completing restores the completion receipt cleanly, then clicking status-todo pill hides it again!
      await browser.eval(`window.__RECEIPT_HARNESS__.restoreDone()`);
      await browser.waitUntil(
        `document.querySelector('[data-testid="task-detail-completion-receipt"]') !== null`,
        "completion receipt reappears when done",
      );
      await browser.eval(`document.querySelector('[data-testid="task-detail-status-todo"]').click()`);
      await browser.waitUntil(
        `document.querySelector('[data-testid="task-detail-completion-receipt"]') === null`,
        "completion receipt disappears when clicking status-todo pill",
      );

      assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${browser.pageErrors.join(" | ")}`);
      assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${browser.consoleErrors.join(" | ")}`);
    } finally {
      await browser?.close();
      await vite?.close();
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
      } catch {
        // ignore
      }
    }
  });
});
