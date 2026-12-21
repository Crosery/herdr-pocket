/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (v0.3.46-beta.3 Track A):
 * - Compiles and mounts the REAL `<AssistantInlineProseNotice />` and `<AssistantInlineExtras />`
 *   components alongside real Desktop stylesheets (`tokens.css`, `app.css`, `assistant-call.css`)
 *   in Headless Chrome across Light + Dark themes and Wide (1440x900), Compact (1024x768),
 *   and real 360px Narrow Sidebar (360x800) containers.
 * - Verifies the Natural Assistant Zero-Button-Bar contract:
 *   1. ZERO standalone `.asst-inline-controls-bar` capsule row below prose; ZERO duplicate
 *      `去处理` / `直达会话` / `看任务` buttons whenever covered by clickable inline anchors or
 *      `notice.agent` / `notice.taskId`; ZERO visible `已同步 手机推送` delivery spam (moved to
 *      the timestamp `title` hover tooltip).
 *   2. `inline-prose-fold-toggle` (`3 条参考` <-> `收起`) and quiet `inline-action-ack` (`不再提醒`)
 *      live directly inside `.asst-inline-meta` on the SAME horizontal row as the timestamp, with
 *      `borderWidth === 0` and transparent background (`rgba(0, 0, 0, 0)`), zero blue/black slabs.
 *   3. Clicking an inline `agent` anchor automatically triggers silent `onAckIncident(incidentKey)`
 *      while clicking a `channel_thread` anchor opens the source peek WITHOUT triggering ack.
 *   4. Historical & live anchor label deduplication:
 *      `"终端 VOD开发 VOD开发 (Crosery 的 MacBook)"` renders cleanly as `"VOD开发"` with 0 redundant
 *      `"终端"` prefix, 0 duplicate tokens, and 0 parenthesized device tail.
 *   5. Collapsible light indented note (`inline-prose-detail-list`): 2px left divider border only
 *      (0 top/right/bottom card border, transparent background), bidirectional expand/collapse,
 *      top-line dot alignment on 3+ line summary, working jump callbacks preserving raw IDs.
 *   6. Ack-Stop failure rollback & retry success (`已收到，后续提醒已停止` at 100% opacity across
 *      entire ancestor chain), zero raw internal ID leakage (`feishu-group:oc_*`, `<host>/hc:*`),
 *      0 clipping, 0 `elementFromPoint` occlusion, 0 emojis, 0 console/page errors.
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

const WIDE_VIEWPORT = { width: 1440, height: 900, containerWidthPx: 720, expectSingleRow: true, label: "wide-1440" } as const;
const COMPACT_DESKTOP_VIEWPORT = { width: 1024, height: 768, containerWidthPx: 680, expectSingleRow: true, label: "compact-1024" } as const;
const SIDEBAR_360_VIEWPORT = { width: 360, height: 800, containerWidthPx: 360, expectSingleRow: false, label: "sidebar-360" } as const;

const HARNESS_HTML_PATH = "/__p0_notice_actions_details_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_notice_actions_details_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_notice_actions_details_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Assistant Natural Prose Notice Acceptance</title>
  </head>
  <body style="margin: 0;">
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

const FIXED_TS = Date.parse("2026-12-21T21:22:00+08:00");
const RAW_FEISHU_GROUP_ID = "feishu-group:oc_deadbeef1234";
const RAW_AGENT_KEY = "32bfdcc1f909/hc:t5bt";
const VOD_AGENT_KEY = "studio-mac/hc:vod01";

function makeInitialNotices(): Notice[] {
  return [
    {
      id: "ta-urgent-1",
      ts: FIXED_TS,
      kind: "blocked",
      title: "终端 Monitor · 房台码节点更新",
      body: "[[anchor:anc-mon]] 讲清房台码用处了，也更新了给同事看的节点图，需要你确认是否马上切流。",
      verdict: "decide",
      agent: RAW_AGENT_KEY,
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      incidentKey: "incident:ta-monitor-cutover",
      dedupKey: "incident:ta-monitor-cutover",
      acknowledged: false,
      deliveredChannels: ["phone_push", "desktop_notify"],
      anchors: [
        {
          id: "anc-mon",
          label: "终端 封母盘原因分析",
          channel: "terminal",
          targetKind: "agent",
          targetId: RAW_AGENT_KEY,
          status: "urgent",
          detail: "一键直达封母盘原因分析会话",
        },
        {
          id: "anc-wx-peek",
          label: "微信 · 值班店长",
          channel: "wechat",
          targetKind: "channel_thread",
          targetId: "wx_store_mgr",
          status: "urgent",
          detail: "原会话：微信私聊 · 值班店长",
        },
      ],
      collapsibleDetails: [
        {
          id: "det-long-1",
          label: "多行长摘要核验",
          summary:
            "已逐条核对门店一楼与二楼全部桌台二维码路由表、异常断连自动降级兜底策略、回调重试幂等键以及双机房心跳切换窗口，并完成高峰期并发压测、弱网断连恢复验证、慢消费者背压演练与跨节点状态一致性全量回归核对，目前只差你确认是否立刻灰度切流并同步通知现场值班同事核验。",
          status: "done",
          targetKind: "agent",
          targetId: RAW_AGENT_KEY,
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
          targetId: "incident:ta-monitor-cutover",
          primary: true,
        },
        {
          id: "act-handle",
          label: "去处理",
          kind: "open_agent",
          targetId: RAW_AGENT_KEY,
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
      id: "ta-vod-dedup-2",
      ts: FIXED_TS + 60_000,
      kind: "blocked",
      title: "VOD开发 · 等待确认",
      body: "[[anchor:anc-vod]] 已经把转码重试和断点续传逻辑修完，等你顺手点进去看一眼结果。",
      verdict: "decide",
      agent: VOD_AGENT_KEY,
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      incidentKey: "incident:ta-vod-jump-ack",
      dedupKey: "incident:ta-vod-jump-ack",
      acknowledged: false,
      deliveredChannels: ["phone_push", "desktop_notify"],
      anchors: [
        {
          id: "anc-vod",
          label: "终端 VOD开发 VOD开发 (Crosery 的 MacBook)",
          channel: "terminal",
          targetKind: "agent",
          targetId: VOD_AGENT_KEY,
          status: "waiting",
        },
      ],
      actions: [
        {
          id: "act-vod-open",
          label: "去处理",
          kind: "open_agent",
          targetId: VOD_AGENT_KEY,
        },
      ],
    },
    {
      id: "ta-raw-id-sanitize-3",
      ts: FIXED_TS + 120_000,
      kind: "blocked",
      title: RAW_AGENT_KEY,
      body: "刚收到 " + RAW_FEISHU_GROUP_ID + " 反馈，已转发至 " + RAW_AGENT_KEY + " 跟进排查。",
      verdict: "decide",
      agent: RAW_AGENT_KEY,
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      deliveredChannels: ["feishu"],
      origin: {
        channel: "feishu",
        chatType: "group",
        sender: RAW_FEISHU_GROUP_ID,
        threadId: RAW_FEISHU_GROUP_ID,
      },
      collapsibleDetails: [
        {
          id: "raw-d1",
          label: RAW_FEISHU_GROUP_ID,
          summary: "已派发给 " + RAW_AGENT_KEY + " 自动复测",
          status: "waiting",
          targetKind: "agent",
          targetId: RAW_AGENT_KEY,
        },
      ],
      actions: [
        {
          id: "raw-act-open",
          label: "去处理",
          kind: "open_agent",
          targetId: RAW_AGENT_KEY,
        },
      ],
    },
  ];
}

function HarnessApp() {
  const [resetEpoch, setResetEpoch] = useState(0);
  const [containerWidth, setContainerWidth] = useState<number>(720);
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
    if (key === "incident:ta-monitor-cutover" && failNextAck) {
      setFailNextAck(false);
      logRef.current.acks.push({ key, ok: false });
      return { ok: false, error: "确认请求超时，请点击重试" };
    }
    logRef.current.acks.push({ key, ok: true });
    if (key === "incident:ta-extras-1") {
      setExtrasAcked(true);
      return { ok: true };
    }
    setNotices((prev) =>
      prev.map((n) => (n.incidentKey === key ? { ...n, acknowledged: true } : n)),
    );
    return { ok: true };
  };

  (window as unknown as Record<string, unknown>).__TA_HARNESS__ = {
    getLog: () => logRef.current,
    reset: (widthPx = 720) => {
      logRef.current = { openedAgents: [], openedTasks: [], prefills: [], acks: [] };
      setContainerWidth(widthPx);
      setNotices(makeInitialNotices());
      setExtrasAcked(false);
      setFailNextAck(true);
      setResetEpoch((n) => n + 1);
    },
  };

  const padX = containerWidth <= 380 ? 12 : 24;

  return (
    <div
      key={resetEpoch}
      className="assistant-pane-root"
      data-testid="ta-pane-root"
      style={{
        width: containerWidth + "px",
        maxWidth: "100vw",
        minHeight: "100vh",
        background: "var(--page)",
        color: "var(--ink)",
        padding: "16px " + padX + "px",
        boxSizing: "border-box",
      }}
    >
      <div
        className="chat-scroll"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "16px",
          width: "100%",
          minWidth: 0,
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

        <div data-testid="ta-extras-host" style={{ paddingTop: "6px", width: "100%", minWidth: 0 }}>
          <AssistantInlineExtras
            anchors={[
              {
                id: "ex-raw-anc",
                label: RAW_FEISHU_GROUP_ID,
                channel: "feishu",
                targetKind: "channel_thread",
                targetId: RAW_FEISHU_GROUP_ID,
                status: "waiting",
              },
            ]}
            collapsibleDetails={[
              {
                id: "ex-1",
                label: "网关检查",
                summary: "双通道延迟均在 40ms 以内",
                status: "done",
                targetKind: "agent",
                targetId: RAW_AGENT_KEY,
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
                targetId: "incident:ta-extras-1",
                primary: true,
              },
              {
                id: "ex-task",
                label: "看任务",
                kind: "open_task",
                targetId: "task-mobile-hotfix",
              },
            ]}
            incidentKey="incident:ta-extras-1"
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
    name: "p0-natural-notice-harness",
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-ta-notice-cdp-"));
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

describe("P0 Track A Desktop UI: Natural Assistant Zero Button Bar, Inline Meta Links, Silent Anchor Jump Ack, Anchor Dedup & Zero Raw IDs (Real Vite + Chrome)", () => {
  test("enforces zero controls bar, borderless timestamp-row fold & ack links, anchor dedup, silent jump auto-ack, light 2px note list, and 0 clip/occlusion across Light/Dark x 1440/1024/360", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-ta-notice-vite-"));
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
        `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 3`,
        "AssistantInlineProseNotice items rendered",
      );

      const themePageBgs: Record<string, string> = {};

      for (const scheme of ["light", "dark"] as const) {
        await browser.setColorScheme(scheme);

        for (const vp of [WIDE_VIEWPORT, COMPACT_DESKTOP_VIEWPORT, SIDEBAR_360_VIEWPORT] as const) {
          await browser.setViewport(vp.width, vp.height);
          await browser.eval(`window.__TA_HARNESS__.reset(${vp.containerWidthPx})`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"][data-acked="0"] [data-testid="inline-action-ack"]') !== null`,
            `${scheme}@${vp.label} reset complete`,
          );

          const tag = `${scheme}@${vp.label}(${vp.width}x${vp.height})`;

          // 1) Zero controls bar, zero redundant open_agent buttons, borderless fold/ack links inline inside .asst-inline-meta,
          //    no visible "已同步 手机推送" spam (moved to timestamp title tooltip), anchor label dedup, 0 clip/occlusion.
          const layoutAudit = await browser.eval<{
            pageBg: string;
            controlsBarCount: number;
            redundantOpenAgentCount: number;
            foldInsideMeta: boolean;
            ackInsideMeta: boolean;
            foldText: string;
            ackText: string;
            foldBorderWidth: number;
            foldBg: string;
            ackBorderWidth: number;
            ackBg: string;
            metaRowDeltaY: number;
            timeTitle: string;
            hasSyncSpamInDom: boolean;
            vodAnchorText: string;
            monAnchorText: string;
            paneOverflowX: boolean;
            fullText: string;
            controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitTag: string }>;
          }>(`(() => {
            const rootPane = document.querySelector('[data-testid="ta-pane-root"]');
            const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
            const urgent = notices[0];
            const vodNotice = notices[1];
            const meta = urgent.querySelector('.asst-inline-meta');
            const timeEl = meta?.querySelector('[data-testid="inline-prose-meta-time"]');
            const fold = meta?.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const ack = meta?.querySelector('[data-testid="inline-action-ack"]');
            const vodAnchor = vodNotice.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-vod"]');
            const monAnchor = urgent.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-mon"]');
            if (!(rootPane instanceof HTMLElement) || !(meta instanceof HTMLElement) || !(timeEl instanceof HTMLElement) || !(fold instanceof HTMLElement) || !(ack instanceof HTMLElement) || !(vodAnchor instanceof HTMLElement) || !(monAnchor instanceof HTMLElement)) {
              throw new Error("Missing natural inline prose elements");
            }
            const tr = timeEl.getBoundingClientRect();
            const fr = fold.getBoundingClientRect();
            const ar = ack.getBoundingClientRect();
            const csFold = getComputedStyle(fold);
            const csAck = getComputedStyle(ack);
            const paneRect = rootPane.getBoundingClientRect();

            const allBtns = Array.from(rootPane.querySelectorAll('button'));
            const controls = allBtns.map((btn) => {
              btn.scrollIntoView({ block: 'center', inline: 'nearest' });
              const r = btn.getBoundingClientRect();
              const clipped =
                r.left < paneRect.left - 0.5 ||
                r.right > paneRect.right + 0.5 ||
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

            const fullText = document.body.innerText || '';
            return {
              pageBg: getComputedStyle(rootPane).backgroundColor,
              controlsBarCount: document.querySelectorAll('.asst-inline-controls-bar, [data-testid="inline-prose-controls-bar"]').length,
              redundantOpenAgentCount: document.querySelectorAll('[data-testid="inline-action-open_agent"]').length,
              foldInsideMeta: meta.contains(fold),
              ackInsideMeta: meta.contains(ack),
              foldText: (fold.textContent || '').trim(),
              ackText: (ack.textContent || '').trim(),
              foldBorderWidth: parseFloat(csFold.borderTopWidth) + parseFloat(csFold.borderBottomWidth) + parseFloat(csFold.borderLeftWidth) + parseFloat(csFold.borderRightWidth),
              foldBg: csFold.backgroundColor,
              ackBorderWidth: parseFloat(csAck.borderTopWidth) + parseFloat(csAck.borderBottomWidth) + parseFloat(csAck.borderLeftWidth) + parseFloat(csAck.borderRightWidth),
              ackBg: csAck.backgroundColor,
              metaRowDeltaY: Math.max(Math.abs(tr.top - fr.top), Math.abs(tr.top - ar.top)),
              timeTitle: timeEl.getAttribute('title') || '',
              hasSyncSpamInDom: fullText.includes('已同步 手机推送') || fullText.includes('已同步 桌面通知'),
              vodAnchorText: (vodAnchor.textContent || '').trim(),
              monAnchorText: (monAnchor.textContent || '').trim(),
              paneOverflowX: rootPane.scrollWidth > rootPane.clientWidth + 1,
              fullText,
              controls,
            };
          })()`);

          themePageBgs[scheme] = layoutAudit.pageBg;

          assert.equal(layoutAudit.controlsBarCount, 0, `[${tag}] standalone .asst-inline-controls-bar must NOT exist`);
          assert.equal(layoutAudit.redundantOpenAgentCount, 0, `[${tag}] redundant open_agent ('去处理') button covered by inline anchor must NOT render`);
          assert.equal(layoutAudit.foldInsideMeta, true, `[${tag}] fold toggle must live inside .asst-inline-meta`);
          assert.equal(layoutAudit.ackInsideMeta, true, `[${tag}] ack link must live inside .asst-inline-meta`);
          assert.equal(layoutAudit.foldText, "3 条参考", `[${tag}] collapsed fold link must read '3 条参考'`);
          assert.equal(layoutAudit.ackText, "不再提醒", `[${tag}] quiet ack link must read '不再提醒' (never '知道了')`);
          assert.equal(layoutAudit.foldBorderWidth, 0, `[${tag}] fold link must have 0 border`);
          assert.equal(layoutAudit.foldBg, "rgba(0, 0, 0, 0)", `[${tag}] fold link must have transparent background`);
          assert.equal(layoutAudit.ackBorderWidth, 0, `[${tag}] ack link must have 0 border`);
          assert.equal(layoutAudit.ackBg, "rgba(0, 0, 0, 0)", `[${tag}] ack link must have transparent background (no blue/black slab)`);
          assert.ok(layoutAudit.metaRowDeltaY <= 5, `[${tag}] time, fold link & ack link must sit on the same row (deltaY=${layoutAudit.metaRowDeltaY})`);
          assert.equal(layoutAudit.hasSyncSpamInDom, false, `[${tag}] visible DOM must NOT spam '已同步 手机推送'`);
          assert.match(layoutAudit.timeTitle, /已同步 手机推送 · 桌面通知/, `[${tag}] timestamp title tooltip must carry delivery channels`);
          assert.equal(layoutAudit.vodAnchorText, "VOD开发", `[${tag}] duplicate terminal anchor must deduplicate cleanly to 'VOD开发' (got '${layoutAudit.vodAnchorText}')`);
          assert.equal(layoutAudit.monAnchorText, "封母盘原因分析", `[${tag}] terminal anchor must strip redundant '终端' prefix (got '${layoutAudit.monAnchorText}')`);
          assert.equal(layoutAudit.paneOverflowX, false, `[${tag}] pane must have 0 horizontal overflow`);
          assert.equal(EMOJI_RE.test(layoutAudit.fullText), false, `[${tag}] rendered UI must contain 0 emojis`);

          for (const ctrl of layoutAudit.controls) {
            assert.equal(ctrl.clipped, false, `[${tag}] button "${ctrl.label}" clipped`);
            assert.equal(ctrl.hitSelf, true, `[${tag}] button "${ctrl.label}" occluded by ${ctrl.hitTag}`);
          }

          // 2) Clicking a channel_thread anchor opens peek ONLY (must NOT trigger onAckIncident),
          //    while clicking an agent anchor triggers BOTH onOpenAgent AND silent onAckIncident!
          await browser.eval(`document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-wx-peek"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="inline-prose-anchor-peek"]') !== null`,
            `${tag} channel_thread anchor peek opened`,
          );
          const afterPeekLog = await browser.eval<{ acks: Array<{ key: string; ok: boolean }> }>(
            `window.__TA_HARNESS__.getLog()`,
          );
          assert.equal(
            afterPeekLog.acks.length,
            0,
            `[${tag}] clicking channel_thread anchor to open peek must NEVER trigger onAckIncident`,
          );
          // Close peek bidirectionally
          await browser.eval(`document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-wx-peek"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="inline-prose-anchor-peek"]') === null`,
            `${tag} channel_thread anchor peek closed`,
          );

          // Click VOD agent anchor -> navigates AND silently acks incident:ta-vod-jump-ack
          await browser.eval(`document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-vod"]').click()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1]?.getAttribute('data-acked') === '1'`,
            `${tag} clicking agent anchor silently acknowledged incident`,
          );
          const afterVodJumpLog = await browser.eval<{
            openedAgents: string[];
            acks: Array<{ key: string; ok: boolean }>;
          }>(`window.__TA_HARNESS__.getLog()`);
          assert.equal(afterVodJumpLog.openedAgents.includes("studio-mac/hc:vod01"), true, `[${tag}] clicking VOD anchor must jump to real agent key`);
          assert.equal(
            afterVodJumpLog.acks.some((a) => a.key === "incident:ta-vod-jump-ack" && a.ok),
            true,
            `[${tag}] clicking agent anchor must auto-ack incident silently`,
          );

          // 3) Expand light 2px left-border note list -> verify zero heavy box border/bg, top-line dot alignment
          //    on 3+ line summary, working jump callbacks, and bidirectional collapse (`3 条参考` <-> `收起`).
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length === 3`,
            `${tag} light note detail list expanded`,
          );

          const noteAudit = await browser.eval<{
            foldText: string;
            ariaExpanded: string | null;
            leftBorderWidth: number;
            otherBordersWidth: number;
            listBg: string;
            rowAlignItems: string;
            jumpClipped: boolean;
            jumpHitSelf: boolean;
            longTextHeight: number;
            firstLineHeight: number;
            dotOffsetFromTextTop: number;
            dotRatioInTextHeight: number;
          }>(`(() => {
            const rootPane = document.querySelector('[data-testid="ta-pane-root"]');
            const paneRect = rootPane.getBoundingClientRect();
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            const fold = urgent.querySelector('[data-testid="inline-prose-fold-toggle"]');
            const list = urgent.querySelector('[data-testid="inline-prose-detail-list"]');
            const rows = list.querySelectorAll('.asst-inline-peek-row');
            const row1 = rows[0];
            const dot1 = row1.querySelector('.asst-inline-dot');
            const text1 = row1.querySelector('.asst-inline-peek-row-text');
            const jump1 = row1.querySelector('.asst-inline-row-jump');
            row1.scrollIntoView({ block: 'center', inline: 'nearest' });

            const csList = getComputedStyle(list);
            const csRow1 = getComputedStyle(row1);
            const dotRect = dot1.getBoundingClientRect();
            const textRect = text1.getBoundingClientRect();
            const jumpRect = jump1.getBoundingClientRect();
            const firstLineHeight = parseFloat(csRow1.lineHeight);
            const dotCenterY = dotRect.top + dotRect.height / 2;
            const jumpHit = document.elementFromPoint(jumpRect.left + jumpRect.width / 2, jumpRect.top + jumpRect.height / 2);

            return {
              foldText: (fold.textContent || '').trim(),
              ariaExpanded: fold.getAttribute('aria-expanded'),
              leftBorderWidth: parseFloat(csList.borderLeftWidth),
              otherBordersWidth:
                parseFloat(csList.borderTopWidth) + parseFloat(csList.borderRightWidth) + parseFloat(csList.borderBottomWidth),
              listBg: csList.backgroundColor,
              rowAlignItems: csRow1.alignItems,
              jumpClipped:
                jumpRect.left < paneRect.left - 0.5 ||
                jumpRect.right > paneRect.right + 0.5 ||
                jumpRect.right > window.innerWidth + 0.5 ||
                jumpRect.width <= 0,
              jumpHitSelf: Boolean(jumpHit && (jumpHit === jump1 || jump1.contains(jumpHit))),
              longTextHeight: textRect.height,
              firstLineHeight,
              dotOffsetFromTextTop: dotCenterY - textRect.top,
              dotRatioInTextHeight: (dotCenterY - textRect.top) / Math.max(1, textRect.height),
            };
          })()`);

          assert.equal(noteAudit.foldText, "收起", `[${tag}] expanded toggle must show '收起'`);
          assert.equal(noteAudit.ariaExpanded, "true");
          assert.ok(noteAudit.leftBorderWidth >= 1.5, `[${tag}] detail note must have 2px left subtle line`);
          assert.equal(noteAudit.otherBordersWidth, 0, `[${tag}] detail note must have 0 top/right/bottom heavy card borders`);
          assert.equal(noteAudit.listBg, "rgba(0, 0, 0, 0)", `[${tag}] detail note must have transparent background`);
          assert.ok(
            noteAudit.rowAlignItems === "flex-start" ||
              noteAudit.rowAlignItems === "start" ||
              noteAudit.rowAlignItems === "flow-start",
            `[${tag}] detail row must top-align items (got ${noteAudit.rowAlignItems})`,
          );
          assert.equal(noteAudit.jumpClipped, false, `[${tag}] jump link must not clip`);
          assert.equal(noteAudit.jumpHitSelf, true, `[${tag}] jump link must pass elementFromPoint hit-test`);
          assert.ok(noteAudit.longTextHeight >= noteAudit.firstLineHeight * 2.5, `[${tag}] long summary must wrap >= 3 lines`);
          assert.ok(
            Math.abs(noteAudit.dotOffsetFromTextTop - noteAudit.firstLineHeight / 2) <= 3.5,
            `[${tag}] dot center must anchor to line-1 midpoint (offset=${noteAudit.dotOffsetFromTextTop})`,
          );
          assert.ok(noteAudit.dotRatioInTextHeight < 0.35, `[${tag}] dot must stay near line 1`);

          // Collapse detail note bidirectionally
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-detail-list"]') === null`,
            `${tag} detail note collapsed`,
          );

          // 4) Click quiet `不再提醒` ack link -> 1st failure retains link + shows error; retry succeeds -> full-opacity acked confirmation
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-ack-error"]') !== null`,
            `${tag} ack error alert rendered`,
          );
          const failAudit = await browser.eval<{ errText: string; ackLinkStillPresent: boolean; ackedTagAbsent: boolean }>(`(() => {
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            return {
              errText: urgent.querySelector('[data-testid="inline-prose-ack-error"]')?.textContent || '',
              ackLinkStillPresent: urgent.querySelector('[data-testid="inline-action-ack"]') !== null,
              ackedTagAbsent: urgent.querySelector('[data-testid="inline-prose-acked-tag"]') === null,
            };
          })()`);
          assert.match(failAudit.errText, /确认请求超时/);
          assert.equal(failAudit.ackLinkStillPresent, true);
          assert.equal(failAudit.ackedTagAbsent, true);

          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-prose-acked-tag"]') !== null`,
            `${tag} acked tag rendered after retry`,
          );

          const ackedAudit = await browser.eval<{
            ackedText: string;
            ancestorOpacities: Array<{ tag: string; cls: string; opacity: string }>;
            ackLinkGone: boolean;
            errGone: boolean;
          }>(`(() => {
            const urgent = document.querySelector('[data-testid="assistant-inline-prose-item"]');
            const tagEl = urgent.querySelector('[data-testid="inline-prose-acked-tag"]');
            const ancestorOpacities = [];
            let cur = tagEl;
            while (cur && cur instanceof HTMLElement) {
              ancestorOpacities.push({
                tag: cur.tagName,
                cls: String(cur.className || ''),
                opacity: getComputedStyle(cur).opacity,
              });
              cur = cur.parentElement;
            }
            return {
              ackedText: (tagEl.textContent || '').trim(),
              ancestorOpacities,
              ackLinkGone: urgent.querySelector('[data-testid="inline-action-ack"]') === null,
              errGone: urgent.querySelector('[data-testid="inline-prose-ack-error"]') === null,
            };
          })()`);

          assert.equal(ackedAudit.ackedText, "已收到，后续提醒已停止");
          assert.equal(ackedAudit.ackLinkGone, true);
          assert.equal(ackedAudit.errGone, true);
          for (const node of ackedAudit.ancestorOpacities) {
            assert.equal(
              node.opacity,
              "1",
              `[${tag}] 已收到，后续提醒已停止 and every ancestor must have opacity === "1" (found ${node.opacity} on ${node.tag}.${node.cls})`,
            );
          }

          // 5) Zero raw internal ID leakage across notice 3 details, origin peek, and AssistantInlineExtras
          await browser.eval(`(() => {
            const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
            const rawNotice = notices[2];
            rawNotice.querySelector('[data-testid="inline-prose-fold-toggle"]').click();
            const rawOriginAnchor = rawNotice.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="origin"]');
            if (rawOriginAnchor) rawOriginAnchor.click();
            const extrasAnchor = document.querySelector('[data-testid="ta-extras-host"] [data-testid="inline-prose-anchor"]');
            if (extrasAnchor) extrasAnchor.click();
          })()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="inline-prose-anchor-peek"]').length === 2`,
            `${tag} both anchor peeks opened`,
          );

          const rawIdAudit = await browser.eval<{ visibleText: string; titles: string[] }>(`(() => ({
            visibleText: document.body.innerText || '',
            titles: Array.from(document.querySelectorAll('[title]')).map((el) => el.getAttribute('title') || ''),
          }))()`);
          const combinedVisible = `${rawIdAudit.visibleText}\n${rawIdAudit.titles.join("\n")}`;
          assert.equal(combinedVisible.includes("oc_deadbeef1234"), false, `[${tag}] raw oc_deadbeef1234 must NEVER leak`);
          assert.equal(combinedVisible.includes("feishu-group:"), false, `[${tag}] raw feishu-group: must NEVER leak`);
          assert.equal(combinedVisible.includes("32bfdcc1f909/hc:"), false, `[${tag}] raw 32bfdcc1f909/hc: must NEVER leak`);
          assert.equal(combinedVisible.includes("hc:t5bt"), false, `[${tag}] raw hc:t5bt must NEVER leak`);
          assert.match(rawIdAudit.visibleText, /飞书群聊/);
          assert.match(rawIdAudit.visibleText, /Agent 会话/);

          // Trigger `回复飞书` explicit secondary action + AssistantInlineExtras fold + ack
          await browser.eval(`document.querySelector('[data-testid="assistant-inline-prose-item"] [data-testid="inline-action-reply_channel"]').click()`);
          await browser.eval(`document.querySelector('[data-testid="ta-extras-host"] [data-testid="inline-prose-fold-toggle"]').click()`);
          await browser.waitUntil(
            `document.querySelectorAll('[data-testid="ta-extras-host"] [data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length === 2`,
            `${tag} AssistantInlineExtras detail note expanded`,
          );
          await browser.eval(`document.querySelector('[data-testid="ta-extras-host"] [data-testid="inline-action-ack"]').click()`);
          await browser.waitUntil(
            `document.querySelector('[data-testid="ta-extras-host"] [data-testid="inline-prose-acked-tag"]') !== null`,
            `${tag} AssistantInlineExtras acked tag rendered`,
          );

          // Click detail row jump on raw notice -> preserves real raw agent key on callback
          await browser.eval(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[2].querySelector('.asst-inline-row-jump').click()`);
          await browser.eval(`document.querySelector('[data-testid="ta-extras-host"] [data-testid="inline-action-open_task"]').click()`);

          const finalLog = await browser.eval<{
            openedAgents: string[];
            openedTasks: Array<string | undefined>;
            prefills: string[];
            acks: Array<{ key: string; ok: boolean }>;
          }>(`window.__TA_HARNESS__.getLog()`);
          assert.equal(finalLog.openedAgents.includes("32bfdcc1f909/hc:t5bt"), true, `[${tag}] detail jump must preserve raw agent key`);
          assert.equal(finalLog.openedTasks.includes("task-mobile-hotfix"), true, `[${tag}] non-redundant open_task must fire onOpenTask`);
          assert.ok(finalLog.prefills.some((p) => p.includes("飞书")), `[${tag}] reply_channel must invoke onPrefillReply`);
          assert.ok(
            finalLog.acks.some((a) => a.key === "incident:ta-extras-1" && a.ok),
            `[${tag}] AssistantInlineExtras ack must invoke onAckIncident`,
          );
        }
      }

      assert.notEqual(
        themePageBgs.light,
        themePageBgs.dark,
        `Light and Dark surfaces must be distinct (got ${JSON.stringify(themePageBgs)})`,
      );

      assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${browser.pageErrors.join(" | ")}`);
      assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${browser.consoleErrors.join(" | ")}`);
    } finally {
      await browser?.close();
      (vite?.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite?.close();
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
      } catch {
        // ignore cleanup errors
      }
    }
  });
});
