/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (v0.3.46-beta.2 Track 14):
 * - Compiles and mounts the REAL `<AssistantInlineProseNotice />` and `<AssistantInlineExtras />`
 *   components alongside real Desktop stylesheets (`tokens.css`, `app.css`, `assistant-call.css`)
 *   in Headless Chrome across Light + Dark themes and Wide (1440x900) + Narrow (1024x768) viewports.
 * - Verifies:
 *   1. Unified horizontal capsule controls bar (`.asst-inline-controls-bar`) aligning the
 *      `展开明细（N 项）` disclosure pill and action pills (`知道了` / `去处理` / `回复`) on one
 *      clean horizontal row with capsule radii (`borderRadius >= 12px`), semantic icons, soft-tinted
 *      primary capsule styling (never a harsh black slab), zero clipping, and zero `elementFromPoint` occlusion.
 *   2. Collapsible structured mini detail card (`.asst-inline-peek-list`): rounded bordered card
 *      expands & collapses bidirectionally, renders readable rows, and triggers `直达` callbacks.
 *   3. Ack-Stop interaction: simulated failure preserves `知道了` for retry & surfaces error alert;
 *      subsequent retry succeeds and smoothly transitions to the muted-mint capsule badge
 *      `已收到，后续提醒已停止` while keeping remaining action pills aligned on the controls bar.
 *   4. `<AssistantInlineExtras />` shares identical controls bar, detail card, and ack capsule parity.
 *   5. Zero emojis, zero console errors, zero uncaught page exceptions.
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
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const WIDE_VIEWPORT = { width: 1440, height: 900 } as const;
const NARROW_VIEWPORT = { width: 1024, height: 768 } as const;

const HARNESS_HTML_PATH = "/__p0_notice_actions_details_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_notice_actions_details_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_notice_actions_details_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Assistant Notice Controls & Details Acceptance</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Notice } from "@herdr-pocket/protocol";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/assistant-call.css";
import {
  AssistantInlineExtras,
  AssistantInlineProseNotice,
} from "./components/AssistantInlineProseNotice";

interface HarnessLog {
  openedAgents: string[];
  openedTasks: Array<string | undefined>;
  prefills: string[];
  acks: Array<{ key: string; ok: boolean }>;
}

const FIXED_TS = Date.parse("2026-12-21T14:55:00+08:00");

function makeInitialNotices(): Notice[] {
  return [
    {
      id: "t14-urgent-1",
      ts: FIXED_TS,
      kind: "blocked",
      title: "终端 Monitor · 房台码节点更新",
      body: "[[anchor:anc-mon]] 讲清房台码用处了，也更新了给同事看的节点图，需要你确认是否马上切流。",
      verdict: "decide",
      agent: "mac-studio/hc:monitor",
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      incidentKey: "incident:t14-monitor-cutover",
      dedupKey: "incident:t14-monitor-cutover",
      acknowledged: false,
      deliveredChannels: ["phone_push", "desktop_notify"],
      anchors: [
        {
          id: "anc-mon",
          label: "终端 Monitor",
          channel: "terminal",
          targetKind: "agent",
          targetId: "mac-studio/hc:monitor",
          status: "urgent",
          detail: "一键直达 Monitor 会话",
        },
      ],
      collapsibleDetails: [
        {
          id: "det-1",
          label: "房台码说明",
          summary: "已确认仅负责扫码定位与桌号绑定",
          status: "done",
          targetKind: "agent",
          targetId: "mac-studio/hc:monitor",
        },
        {
          id: "det-2",
          label: "节点图同步",
          summary: "已输出新版架构节点图待同事核对",
          status: "waiting",
          targetKind: "task",
          targetId: "task-node-graph",
        },
        {
          id: "det-3",
          label: "灰度切流窗口",
          summary: "等待你确认后启动第二阶段切换",
          status: "urgent",
        },
      ],
      actions: [
        {
          id: "act-ack",
          label: "知道了",
          kind: "ack",
          targetId: "incident:t14-monitor-cutover",
          primary: true,
        },
        {
          id: "act-handle",
          label: "去处理",
          kind: "open_agent",
          targetId: "mac-studio/hc:monitor",
        },
        {
          id: "act-reply",
          label: "回复飞书",
          kind: "reply_channel",
          channel: "feishu",
        },
      ],
    },
    {
      id: "t14-auto-done-2",
      ts: FIXED_TS + 60_000,
      kind: "done",
      title: "日常巡检完成",
      body: "后端回归测试已经全部跑绿，暂时不用你介入。",
      verdict: "ok",
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      deliveredChannels: ["phone_push", "desktop_notify"],
      collapsibleDetails: [
        { id: "auto-1", label: "接口契约", summary: "42 项全部通过", status: "done" },
        { id: "auto-2", label: "缓存一致性", summary: "0 项异常漂移", status: "done" },
      ],
    },
  ];
}

function HarnessApp() {
  const [resetEpoch, setResetEpoch] = useState(0);
  const [notices, setNotices] = useState<Notice[]>(() => makeInitialNotices());
  const [extrasAcked, setExtrasAcked] = useState(false);
  const [failNextAck, setFailNextAck] = useState(true);

  const logRef = React.useRef<HarnessLog>({
    openedAgents: [],
    openedTasks: [],
    prefills: [],
    acks: [],
  });

  const handleAck = async (key: string) => {
    if (key === "incident:t14-monitor-cutover" && failNextAck) {
      setFailNextAck(false);
      logRef.current.acks.push({ key, ok: false });
      return { ok: false, error: "确认请求超时，请点击重试" };
    }
    logRef.current.acks.push({ key, ok: true });
    if (key === "incident:t14-extras-1") {
      setExtrasAcked(true);
      return { ok: true };
    }
    setNotices((prev) =>
      prev.map((n) => (n.incidentKey === key ? { ...n, acknowledged: true } : n)),
    );
    return { ok: true };
  };

  (window as unknown as Record<string, unknown>).__T14_HARNESS__ = {
    getLog: () => logRef.current,
    reset: () => {
      logRef.current = { openedAgents: [], openedTasks: [], prefills: [], acks: [] };
      setNotices(makeInitialNotices());
      setExtrasAcked(false);
      setFailNextAck(true);
      setResetEpoch((n) => n + 1);
    },
  };

  return (
    <div
      key={resetEpoch}
      className="assistant-pane-root"
      style={{
        minHeight: "100vh",
        background: "var(--page)",
        color: "var(--ink)",
        padding: "24px 28px",
        boxSizing: "border-box",
      }}
    >
      <div
        className="chat-scroll"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "18px",
          maxWidth: "720px",
        }}
      >
        {notices.map((notice) => (
          <AssistantInlineProseNotice
            key={notice.id}
            notice={notice}
            onOpenAgent={(k) => logRef.current.openedAgents.push(k)}
            onOpenTask={(id) => logRef.current.openedTasks.push(id)}
            onAckIncident={handleAck}
            onPrefillReply={(p) => logRef.current.prefills.push(p)}
          />
        ))}

        <div data-testid="t14-extras-host" style={{ paddingTop: "6px" }}>
          <AssistantInlineExtras
            collapsibleDetails={[
              {
                id: "ex-1",
                label: "网关检查",
                summary: "双通道延迟均在 40ms 以内",
                status: "done",
                targetKind: "agent",
                targetId: "mac-studio/hc:gw",
              },
              {
                id: "ex-2",
                label: "待审任务",
                summary: "移动端热更包已就绪",
                status: "waiting",
                targetKind: "task",
                targetId: "task-mobile-hotfix",
              },
            ]}
            actions={[
              {
                id: "ex-ack",
                label: "知道了",
                kind: "ack",
                targetId: "incident:t14-extras-1",
                primary: true,
              },
              {
                id: "ex-task",
                label: "看任务",
                kind: "open_task",
                targetId: "task-mobile-hotfix",
              },
            ]}
            incidentKey="incident:t14-extras-1"
            acknowledged={extrasAcked}
            onOpenAgent={(k) => logRef.current.openedAgents.push(k)}
            onOpenTask={(id) => logRef.current.openedTasks.push(id)}
            onAckIncident={handleAck}
            onPrefillReply={(p) => logRef.current.prefills.push(p)}
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function noticeHarnessPlugin(): Plugin {
  return {
    name: "p0-notice-actions-details-harness",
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t14-notice-cdp-"));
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
          // retry until DevTools JSON endpoint responds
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
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
      } catch { /* ignore */ }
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
    const exitPromise = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitPromise;
    if (this.proc.exitCode === null) {
      const killPromise = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await killPromise;
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
    } catch { /* ignore */ }
  }
}

describe("P0 Track 14 Desktop UI: Unified Capsule Controls Bar, Structured Detail Card & Calm Ack Pill (Real Vite + Chrome)", () => {
  test("renders unified single-row capsule controls bar, soft-tinted primary & quiet secondary action pills, structured detail card with jump callbacks, error-resilient Ack-Stop pill, and 0 clip/occlusion across Light/Dark x Wide/Narrow", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t14-notice-vite-"));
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
        plugins: [noticeHarnessPlugin()],
      });
      await vite.listen();

      browser = await HeadlessCdpSession.launch(chromeBin);
      await browser.setViewport(WIDE_VIEWPORT.width, WIDE_VIEWPORT.height);
      await browser.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
      await browser.waitUntil(
        `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 2`,
        "AssistantInlineProseNotice items rendered",
      );

      const themePrimaryBgs: Record<string, string> = {};
      const themePageBgs: Record<string, string> = {};

      for (const scheme of ["light", "dark"] as const) {
        await browser.setColorScheme(scheme);

        for (const vp of [WIDE_VIEWPORT, NARROW_VIEWPORT] as const) {
          await browser.setViewport(vp.width, vp.height);
          await browser.eval(`window.__T14_HARNESS__.reset()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"][data-acked="0"] [data-testid="inline-action-ack"]') !== null`,
            `${scheme}@${vp.width}x${vp.height} reset complete`,
          );

          const tag = `${scheme}@${vp.width}x${vp.height}`;

          // 1) Inspect unified controls bar geometry, capsule radii (>= 12px), single-row horizontal alignment,
          //    semantic icons, soft-tinted primary pill, zero clipping, and zero elementFromPoint occlusion.
          const barAudit = await browser.eval<{
            pageBg: string;
            primaryBg: string;
            primaryColor: string;
            secondaryBg: string;
            foldRadius: number;
            ackRadius: number;
            handleRadius: number;
            replyRadius: number;
            sameRowDeltaY: number;
            centerAlignDeltaY: number;
            ackHasIcon: boolean;
            handleHasIcon: boolean;
            replyHasIcon: boolean;
            autoDoneActionCount: number;
            metaOpacity: number;
            fullText: string;
            controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitTag: string }>;
          }>(`(() => {
            const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
            const urgent = notices[0];
            const autoDone = notices[1];
            const bar = urgent.querySelector('.asst-inline-controls-bar');
            const fold = bar?.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const ack = bar?.querySelector('[data-testid="inline-action-ack"]');
            const handle = bar?.querySelector('[data-testid="inline-action-open_agent"]');
            const reply = bar?.querySelector('[data-testid="inline-action-reply_channel"]');
            const meta = urgent.querySelector('.asst-inline-meta');
            const rootPane = document.querySelector('.assistant-pane-root');
            if (!(fold instanceof HTMLElement) || !(ack instanceof HTMLElement) || !(handle instanceof HTMLElement) || !(reply instanceof HTMLElement) || !(meta instanceof HTMLElement) || !(rootPane instanceof HTMLElement)) {
              throw new Error("Missing unified controls bar elements");
            }
            const fr = fold.getBoundingClientRect();
            const ar = ack.getBoundingClientRect();
            const hr = handle.getBoundingClientRect();
            const foldMidY = fr.top + fr.height / 2;
            const ackMidY = ar.top + ar.height / 2;
            const handleMidY = hr.top + hr.height / 2;

            const allBtns = Array.from(document.querySelectorAll('.assistant-pane-root button'));
            const controls = allBtns.map((btn) => {
              btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
              const r = btn.getBoundingClientRect();
              const clipped =
                r.left < -0.5 ||
                r.top < -0.5 ||
                r.right > window.innerWidth + 0.5 ||
                r.bottom > window.innerHeight + 0.5 ||
                r.width <= 0 ||
                r.height <= 0;
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return {
                label: (btn.textContent || '').trim(),
                clipped,
                hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
                hitTag: hit ? hit.tagName + '.' + String(hit.className || '') : 'null',
              };
            });

            return {
              pageBg: getComputedStyle(rootPane).backgroundColor,
              primaryBg: getComputedStyle(ack).backgroundColor,
              primaryColor: getComputedStyle(ack).color,
              secondaryBg: getComputedStyle(handle).backgroundColor,
              foldRadius: parseFloat(getComputedStyle(fold).borderTopLeftRadius),
              ackRadius: parseFloat(getComputedStyle(ack).borderTopLeftRadius),
              handleRadius: parseFloat(getComputedStyle(handle).borderTopLeftRadius),
              replyRadius: parseFloat(getComputedStyle(reply).borderTopLeftRadius),
              sameRowDeltaY: Math.max(Math.abs(fr.top - ar.top), Math.abs(fr.top - hr.top)),
              centerAlignDeltaY: Math.max(Math.abs(foldMidY - ackMidY), Math.abs(foldMidY - handleMidY)),
              ackHasIcon: ack.querySelector('svg') !== null,
              handleHasIcon: handle.querySelector('svg') !== null,
              replyHasIcon: reply.querySelector('svg') !== null,
              autoDoneActionCount: autoDone.querySelectorAll('[data-testid="inline-prose-actions"] button').length,
              metaOpacity: parseFloat(getComputedStyle(meta).opacity),
              fullText: document.body.innerText || '',
              controls,
            };
          })()`);

          themePrimaryBgs[scheme] = barAudit.primaryBg;
          themePageBgs[scheme] = barAudit.pageBg;

          assert.ok(barAudit.foldRadius >= 12, `[${tag}] fold pill borderRadius must be >= 12px (got ${barAudit.foldRadius})`);
          assert.ok(barAudit.ackRadius >= 12, `[${tag}] ack pill borderRadius must be >= 12px (got ${barAudit.ackRadius})`);
          assert.ok(barAudit.handleRadius >= 12, `[${tag}] open_agent pill borderRadius must be >= 12px (got ${barAudit.handleRadius})`);
          assert.ok(barAudit.replyRadius >= 12, `[${tag}] reply pill borderRadius must be >= 12px (got ${barAudit.replyRadius})`);
          assert.ok(barAudit.sameRowDeltaY <= 4, `[${tag}] fold pill & action pills must share one horizontal row (deltaY=${barAudit.sameRowDeltaY})`);
          assert.ok(barAudit.centerAlignDeltaY <= 2.5, `[${tag}] fold pill & action pills must share center baseline (delta=${barAudit.centerAlignDeltaY})`);
          assert.equal(barAudit.ackHasIcon, true, `[${tag}] ack pill must include Check SVG icon`);
          assert.equal(barAudit.handleHasIcon, true, `[${tag}] open_agent pill must include ArrowUpRight SVG icon`);
          assert.equal(barAudit.replyHasIcon, true, `[${tag}] reply_channel pill must include CornerDownLeft SVG icon`);
          assert.notEqual(barAudit.primaryBg, "rgb(24, 24, 27)", `[${tag}] primary pill must be a soft-tinted capsule, never a harsh solid black slab`);
          assert.notEqual(barAudit.primaryBg, "rgb(0, 0, 0)", `[${tag}] primary pill must never use raw pure black fill`);
          assert.equal(barAudit.autoDoneActionCount, 0, `[${tag}] autonomous done notice must keep 0 action buttons`);
          assert.ok(barAudit.metaOpacity < 0.9, `[${tag}] footer telemetry must be calmed down (opacity=${barAudit.metaOpacity})`);
          assert.equal(EMOJI_RE.test(barAudit.fullText), false, `[${tag}] rendered UI must contain 0 emojis`);

          for (const ctrl of barAudit.controls) {
            assert.equal(ctrl.clipped, false, `[${tag}] button "${ctrl.label}" clipped`);
            assert.equal(ctrl.hitSelf, true, `[${tag}] button "${ctrl.label}" occluded by ${ctrl.hitTag}`);
          }

          // 2) Expand structured detail card, verify card geometry + row jump callbacks, then collapse bidirectionally
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length === 3`,
            `${tag} structured detail card expanded`,
          );

          const cardAudit = await browser.eval<{
            foldText: string;
            ariaExpanded: string | null;
            cardRadius: number;
            cardBorderTopWidth: number;
            cardBorderRightWidth: number;
            row2DividerWidth: number;
            jumpRadius: number;
            cardText: string;
          }>(`(() => {
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            const fold = urgent.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const card = urgent.querySelector('[data-testid="inline-prose-detail-list"]');
            const rows = card.querySelectorAll('.asst-inline-peek-row');
            const jump = card.querySelector('.asst-inline-row-jump');
            const csCard = getComputedStyle(card);
            const csRow2 = getComputedStyle(rows[1]);
            const csJump = getComputedStyle(jump);
            return {
              foldText: (fold.textContent || '').trim(),
              ariaExpanded: fold.getAttribute('aria-expanded'),
              cardRadius: parseFloat(csCard.borderTopLeftRadius),
              cardBorderTopWidth: parseFloat(csCard.borderTopWidth),
              cardBorderRightWidth: parseFloat(csCard.borderRightWidth),
              row2DividerWidth: parseFloat(csRow2.borderTopWidth),
              jumpRadius: parseFloat(csJump.borderTopLeftRadius),
              cardText: card.innerText || '',
            };
          })()`);

          assert.equal(cardAudit.foldText, "收起明细", `[${tag}] expanded toggle must show 收起明细`);
          assert.equal(cardAudit.ariaExpanded, "true");
          assert.ok(cardAudit.cardRadius >= 8, `[${tag}] detail card must have rounded corners (got ${cardAudit.cardRadius})`);
          assert.ok(cardAudit.cardBorderTopWidth >= 0.5 && cardAudit.cardBorderRightWidth >= 0.5, `[${tag}] detail card must have full structured border`);
          assert.ok(cardAudit.row2DividerWidth >= 0.5, `[${tag}] detail rows must have hairline separators`);
          assert.ok(cardAudit.jumpRadius >= 10, `[${tag}] 直达 jump button must be a capsule pill (got ${cardAudit.jumpRadius})`);
          assert.match(cardAudit.cardText, /房台码说明/);
          assert.match(cardAudit.cardText, /节点图同步/);

          // Click both `直达` buttons (agent & task) inside detail card
          await browser.eval(`(() => {
            const jumps = document.querySelectorAll('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-detail-list"] .asst-inline-row-jump');
            jumps[0].click();
            jumps[1].click();
          })()`);
          const jumpLog = await browser.eval<{ openedAgents: string[]; openedTasks: Array<string | undefined> }>(
            `window.__T14_HARNESS__.getLog()`,
          );
          assert.deepEqual(jumpLog.openedAgents, ["mac-studio/hc:monitor"], `[${tag}] agent 直达 must fire onOpenAgent`);
          assert.deepEqual(jumpLog.openedTasks, ["task-node-graph"], `[${tag}] task 直达 must fire onOpenTask`);

          // Collapse detail card cleanly
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-detail-list"]') === null`,
            `${tag} detail card collapsed`,
          );

          // 3) Click `知道了` -> first attempt fails (retains button + displays error), retry succeeds -> muted-mint ack capsule!
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-ack-error"]') !== null`,
            `${tag} ack error alert rendered`,
          );
          const failAudit = await browser.eval<{ errText: string; ackBtnStillPresent: boolean; ackedTagAbsent: boolean }>(`(() => {
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            return {
              errText: urgent.querySelector('[data-testid="inline-prose-ack-error"]')?.textContent || '',
              ackBtnStillPresent: urgent.querySelector('[data-testid="inline-action-ack"]') !== null,
              ackedTagAbsent: urgent.querySelector('[data-testid="inline-prose-acked-tag"]') === null,
            };
          })()`);
          assert.match(failAudit.errText, /确认请求超时/);
          assert.equal(failAudit.ackBtnStillPresent, true, `[${tag}] failed ack must preserve 知道了 button for retry`);
          assert.equal(failAudit.ackedTagAbsent, true, `[${tag}] failed ack must not show fake acked badge`);

          // Retry `知道了` -> succeeds, transitions to muted-mint pill `已收到，后续提醒已停止`, keeps `去处理` aligned with fold pill!
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-acked-tag"]') !== null`,
            `${tag} acked pill rendered after retry`,
          );
          const ackedAudit = await browser.eval<{
            ackedText: string;
            ackedRadius: number;
            ackedBorderWidth: number;
            ackBtnGone: boolean;
            errGone: boolean;
            remainingRowDeltaY: number;
          }>(`(() => {
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            const pill = urgent.querySelector('[data-testid="inline-prose-acked-tag"]');
            const fold = urgent.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const handle = urgent.querySelector('[data-testid="inline-action-open_agent"]');
            const csPill = getComputedStyle(pill);
            const fr = fold.getBoundingClientRect();
            const hr = handle.getBoundingClientRect();
            return {
              ackedText: (pill.textContent || '').trim(),
              ackedRadius: parseFloat(csPill.borderTopLeftRadius),
              ackedBorderWidth: parseFloat(csPill.borderTopWidth),
              ackBtnGone: urgent.querySelector('[data-testid="inline-action-ack"]') === null,
              errGone: urgent.querySelector('[data-testid="inline-prose-ack-error"]') === null,
              remainingRowDeltaY: Math.abs((fr.top + fr.height / 2) - (hr.top + hr.height / 2)),
            };
          })()`);
          assert.equal(ackedAudit.ackedText, "已收到，后续提醒已停止");
          assert.ok(ackedAudit.ackedRadius >= 10, `[${tag}] acked badge must be a subtle pill (got ${ackedAudit.ackedRadius})`);
          assert.ok(ackedAudit.ackedBorderWidth >= 0.5, `[${tag}] acked pill must have hairline border`);
          assert.equal(ackedAudit.ackBtnGone, true);
          assert.equal(ackedAudit.errGone, true);
          assert.ok(ackedAudit.remainingRowDeltaY <= 2.5, `[${tag}] 去处理 pill must stay horizontally aligned with 展开明细 after ack`);

          // Trigger `回复飞书` action pill
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-reply_channel"]').click()`);

          // 4) AssistantInlineExtras parity: unified controls bar, expand/collapse, ack capsule
          const extrasAudit = await browser.eval<{ sameRowDeltaY: number; foldRadius: number; taskRadius: number }>(`(() => {
            const host = document.querySelector('[data-testid="t14-extras-host"]');
            const fold = host.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const taskBtn = host.querySelector('[data-testid="inline-action-open_task"]');
            const fr = fold.getBoundingClientRect();
            const tr = taskBtn.getBoundingClientRect();
            return {
              sameRowDeltaY: Math.abs((fr.top + fr.height / 2) - (tr.top + tr.height / 2)),
              foldRadius: parseFloat(getComputedStyle(fold).borderTopLeftRadius),
              taskRadius: parseFloat(getComputedStyle(taskBtn).borderTopLeftRadius),
            };
          })()`);
          assert.ok(extrasAudit.sameRowDeltaY <= 2.5, `[${tag}] AssistantInlineExtras fold & action pills must align horizontally`);
          assert.ok(extrasAudit.foldRadius >= 12 && extrasAudit.taskRadius >= 12);

          await browser.eval(`document.querySelector('[data-testid="t14-extras-host"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="t14-extras-host"] [data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length === 2`,
            `${tag} AssistantInlineExtras detail card expanded`,
          );
          await browser.eval(`document.querySelector('[data-testid="t14-extras-host"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="t14-extras-host"] [data-testid="inline-prose-acked-tag"]') !== null`,
            `${tag} AssistantInlineExtras acked pill rendered`,
          );

          const finalLog = await browser.eval<{ prefills: string[]; acks: Array<{ key: string; ok: boolean }> }>(
            `window.__T14_HARNESS__.getLog()`,
          );
          assert.ok(finalLog.prefills.some((p) => p.includes("飞书")), `[${tag}] reply_channel pill must invoke onPrefillReply`);
          assert.ok(
            finalLog.acks.some((a) => a.key === "incident:t14-extras-1" && a.ok),
            `[${tag}] AssistantInlineExtras ack must invoke onAckIncident`,
          );
        }
      }

      assert.notEqual(
        themePageBgs.light,
        themePageBgs.dark,
        `Light and Dark surfaces must be distinct (got ${JSON.stringify(themePageBgs)})`,
      );
      assert.notEqual(
        themePrimaryBgs.light,
        themePrimaryBgs.dark,
        `Light and Dark primary action pills must adapt to theme tokens (got ${JSON.stringify(themePrimaryBgs)})`,
      );

      assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${browser.pageErrors.join(" | ")}`);
      assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${browser.consoleErrors.join(" | ")}`);
    } finally {
      await browser?.close();
      await vite?.close();
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
      } catch {
        // ignore cleanup errors
      }
    }
  });
});
