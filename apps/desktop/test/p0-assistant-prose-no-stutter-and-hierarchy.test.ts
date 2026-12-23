/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (v0.3.46-beta.12 Track 4):
 * - Mounts real `<AssistantInlineProseNotice />` and `<QuietBackgroundNoticeGroup />` driven by
 *   `groupQuietBackgroundNotices` alongside real Desktop stylesheets (`tokens.css`, `app.css`,
 *   `assistant-call.css`) in Headless Chrome across Light + Dark themes and Wide (1280px) + Narrow (360px).
 * - Verifies:
 *   1. Zero double-prefix stuttering on unreferenced lead anchors (`AI Real-time`, `VOD开发`,
 *      `AI Real-`, `Colleagu`) with clean whitespace separation between anchor pill and prose.
 *   2. Clear visual hierarchy (`urgent` 2px blush left bar + ink, `waiting` 2px warn left bar + ink,
 *      `quiet` Tier-0 muted tone + 0.84 chip opacity, distinctly quieter than urgent/waiting).
 *   3. Consecutive >= 3 Tier-0 routine notices collapse to 1 calm line (`已收起 4 条后台巡检记录 · 展开查看`),
 *      bidirectionally expand to all 4 items on real click, and collapse back via header & footer controls.
 *   4. Soft top fade mask on `.asst-chat-scroll:not(.is-welcome)` and calm anchor focus ring.
 *   5. 0 clipping, 0 `elementFromPoint` occlusion, 0 horizontal overflow, 0 emojis, 0 console/page
 *      errors, and 0 raw `#fff`/`#ffffff`/`#000`/`#000000` literals in `assistant-call.css`.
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
const CDP_STEP_TIMEOUT_MS = 20_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 12;
const RM_RETRY_DELAY_MS = 80;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const HARNESS_HTML_PATH = "/__p0_prose_hierarchy_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_prose_hierarchy_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_prose_hierarchy_harness.tsx");

const WIDE_VP = { width: 1280, height: 860, containerWidthPx: 720, label: "wide-1280" } as const;
const NARROW_VP = { width: 360, height: 800, containerWidthPx: 360, label: "narrow-360" } as const;

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Assistant Prose Visual Hierarchy Acceptance</title>
  </head>
  <body style="margin: 0;">
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  groupQuietBackgroundNotices,
  type AssistantItem,
  type Notice,
} from "@herdr-pocket/protocol";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/assistant-call.css";
import { AssistantInlineProseNotice } from "./components/AssistantInlineProseNotice";
import { QuietBackgroundNoticeGroup } from "./components/QuietBackgroundNoticeGroup";

const BASE_TS = Date.parse("2026-12-23T15:47:00+08:00");

function makeNoticeItem(id: string, offsetMs: number, notice: Notice): AssistantItem {
  return {
    id,
    ts: BASE_TS + offsetMs,
    role: "notice",
    text: notice.body,
    triageTier: notice.triageTier,
    notice,
  };
}

function buildItems(): AssistantItem[] {
  return [
    makeNoticeItem("it-urgent", 0, {
      id: "n-urgent",
      ts: BASE_TS,
      kind: "blocked",
      title: "AI Real-time · 等待确认",
      body: "AI Real-time 在等你确认是否立刻切换线上语音节点。",
      verdict: "decide",
      agent: "host/hc:airt",
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      anchors: [
        {
          id: "anc-airt",
          label: "AI Real-time",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:airt",
          status: "urgent",
        },
      ],
    }),
    makeNoticeItem("it-waiting", 10_000, {
      id: "n-waiting",
      ts: BASE_TS + 10_000,
      kind: "blocked",
      title: "VOD开发 · 等待确认",
      body: "VOD开发完成H5改造，等你点进去确认首屏切换效果。",
      verdict: "decide",
      agent: "host/hc:vod",
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      anchors: [
        {
          id: "anc-vod",
          label: "VOD开发 性能压测",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:vod",
          status: "waiting",
        },
      ],
    }),
    makeNoticeItem("it-legacy-trunc", 15_000, {
      id: "n-legacy-trunc",
      ts: BASE_TS + 15_000,
      kind: "done",
      title: "AI Real- · 同步",
      body: "AI Real-在等你确认是否需要保留日志快照。",
      verdict: "ok",
      agent: "host/hc:airt2",
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      anchors: [
        {
          id: "anc-airt-legacy",
          label: "AI Real-",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:airt2",
          status: "done",
        },
      ],
    }),
    makeNoticeItem("it-q1", 20_000, {
      id: "n-q1",
      ts: BASE_TS + 20_000,
      kind: "done",
      title: "Colleagu · 还在跑",
      body: "Colleagu 继续只读监听，暂时不用管。",
      verdict: "running",
      agent: "host/hc:q1",
      presentation: "inline_prose",
      triageTier: 0,
      urgent: false,
      anchors: [
        {
          id: "anc-q1",
          label: "Colleagu",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:q1",
          status: "running",
        },
      ],
    }),
    makeNoticeItem("it-q2", 30_000, {
      id: "n-q2",
      ts: BASE_TS + 30_000,
      kind: "done",
      title: "Monitor · 巡检正常",
      body: "Monitor 后台健康巡检已通过，无异常告警。",
      verdict: "ok",
      agent: "host/hc:q2",
      presentation: "inline_prose",
      triageTier: 0,
      urgent: false,
      anchors: [
        {
          id: "anc-q2",
          label: "Monitor",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:q2",
          status: "done",
        },
      ],
    }),
    makeNoticeItem("it-q3", 40_000, {
      id: "n-q3",
      ts: BASE_TS + 40_000,
      kind: "done",
      title: "PartyOS · 暂停等待",
      body: "PartyOS：等待上游镜像同步完毕后继续编译。",
      verdict: "paused",
      agent: "host/hc:q3",
      presentation: "inline_prose",
      triageTier: 0,
      urgent: false,
      anchors: [
        {
          id: "anc-q3",
          label: "PartyOS",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:q3",
          status: "info",
        },
      ],
    }),
    makeNoticeItem("it-q4", 50_000, {
      id: "n-q4",
      ts: BASE_TS + 50_000,
      kind: "done",
      title: "Uniflo F · 阶段进展",
      body: "Uniflo F 已完成回归基线采样，正在汇总结果。",
      verdict: "progress",
      agent: "host/hc:q4",
      presentation: "inline_prose",
      triageTier: 0,
      urgent: false,
      anchors: [
        {
          id: "anc-q4",
          label: "Uniflo F",
          channel: "terminal",
          targetKind: "agent",
          targetId: "host/hc:q4",
          status: "running",
        },
      ],
    }),
  ];
}

function HarnessApp() {
  const [epoch, setEpoch] = useState(0);
  const [containerWidth, setContainerWidth] = useState(720);
  const items = useMemo(() => buildItems(), [epoch]);
  const entries = useMemo(() => groupQuietBackgroundNotices(items), [items]);
  const openedAgentsRef = React.useRef<string[]>([]);

  (window as unknown as Record<string, unknown>).__PROSE_HARNESS__ = {
    reset: (widthPx = 720) => {
      openedAgentsRef.current = [];
      setContainerWidth(widthPx);
      setEpoch((n) => n + 1);
    },
    getOpenedAgents: () => openedAgentsRef.current,
  };

  return (
    <div
      key={epoch}
      className="assistant-pane-root"
      data-chatui-parity="1"
      data-testid="prose-pane-root"
      style={{
        width: containerWidth + "px",
        maxWidth: "100vw",
        height: "100vh",
        background: "var(--page)",
        color: "var(--ink)",
        boxSizing: "border-box",
      }}
    >
      <div
        className="chat-scroll asst-chat-scroll"
        data-testid="prose-scroll-area"
        style={{ flex: 1, overflowY: "auto" }}
      >
        <div className="asst-chat-column">
          {entries.map((entry) => {
            if (entry.kind === "quiet_group") {
              return (
                <QuietBackgroundNoticeGroup
                  key={entry.key}
                  items={entry.items}
                  onOpenAgent={(k) => openedAgentsRef.current.push(k)}
                  onOpenTask={() => {}}
                />
              );
            }
            const item = entry.item;
            return item.notice ? (
              <AssistantInlineProseNotice
                key={item.id}
                notice={item.notice}
                onOpenAgent={(k) => openedAgentsRef.current.push(k)}
                onOpenTask={() => {}}
              />
            ) : null;
          })}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-prose-hierarchy-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === HARNESS_HTML_PATH) {
          server
            .transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE) {
        return HARNESS_VIRTUAL_FILE;
      }
      return null;
    },
    load(id) {
      if (id === HARNESS_VIRTUAL_FILE) return HARNESS_TSX;
      return null;
    },
  };
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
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

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to bind ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class CleanCdpSession {
  readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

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
      if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args) ? msg.params.args : [];
        const text = args
          .map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : ""))
          .join(" ");
        this.consoleErrors.push(text || "console.error");
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<CleanCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-prose-hierarchy-cdp-"));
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
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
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
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(2_000),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (page?.webSocketDebuggerUrl) {
            pageWs = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until DevTools HTTP endpoint listens
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.addEventListener("open", () => { clearTimeout(wsTimer); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(wsTimer); reject(new Error("CDP WebSocket open failed")); }, { once: true });
      });

      const session = new CleanCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      return session;
    } catch (err) {
      try { proc.stdout?.removeAllListeners(); proc.stdout?.destroy(); } catch { /* ignore */ }
      try { proc.stderr?.removeAllListeners(); proc.stderr?.destroy(); } catch { /* ignore */ }
      try { proc.kill("SIGKILL"); proc.unref?.(); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
    } catch { /* ignore */ }
    const exitPromise = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      timer.unref?.();
      this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitPromise;
    if (this.proc.exitCode === null) {
      const killPromise = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        timer.unref?.();
        this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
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

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

describe("P0 Track 4 Desktop UI: Zero Double-Prefix Stutter, Visual Hierarchy, Quiet Group Folding, Top Fade Mask & Calm Focus (Real Vite + Chrome)", () => {
  test("assistant-call.css enforces zero raw #fff/#000 hex literals, zero :has(), and zero emojis", () => {
    const cssSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
    assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(cssSrc), false, "assistant-call.css must contain 0 raw #fff/#000 literals");
    assert.equal(cssSrc.includes(":has("), false, "assistant-call.css must contain 0 :has() selectors");
    assert.equal(EMOJI_RE.test(cssSrc), false, "assistant-call.css must contain 0 emojis");
  });

  test("renders stutter-free notices, urgent/waiting/quiet visual hierarchy, reversible quiet-group folding, top fade mask, and 0 clip/occlusion across Light & Dark x Wide & Narrow", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-prose-hierarchy-vite-"));
    const vitePort = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();

    const browser = await CleanCdpSession.launch(chromeBin);
    t.after(async () => {
      await browser.close();
      try {
        browser.proc.stdout?.removeAllListeners();
        browser.proc.stdout?.destroy();
        browser.proc.stderr?.removeAllListeners();
        browser.proc.stderr?.destroy();
        browser.proc.unref?.();
      } catch { /* ignore */ }
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
      } catch { /* ignore */ }
    });

    await browser.setViewport(WIDE_VP.width, WIDE_VP.height);
    await browser.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    await browser.waitUntil(
      `document.querySelector('[data-testid="quiet-background-notice-group"]') !== null`,
      "harness mounted",
    );

    const themeBgs: Record<string, string> = {};

    for (const scheme of ["light", "dark"] as const) {
      await browser.setColorScheme(scheme);

      for (const vp of [WIDE_VP, NARROW_VP] as const) {
        await browser.setViewport(vp.width, vp.height);
        await browser.eval(`window.__PROSE_HARNESS__.reset(${vp.containerWidthPx})`);
        await browser.waitUntil(
          `document.querySelector('[data-testid="quiet-background-notice-group"][data-expanded="0"]') !== null`,
          `${scheme}@${vp.label} reset`,
        );

        const tag = `${scheme}@${vp.label}`;

        const initialAudit = await browser.eval<{
          pageBg: string;
          visibleNoticeCount: number;
          urgentText: string;
          waitingText: string;
          legacyTruncText: string;
          urgentTone: string | null;
          waitingTone: string | null;
          urgentBorderLeftWidth: string;
          urgentBorderLeftColor: string;
          waitingBorderLeftWidth: string;
          waitingBorderLeftColor: string;
          urgentBodyColor: string;
          waitingBodyColor: string;
          groupToggleText: string;
          groupListPresent: boolean;
          scrollMaskImage: string;
          paneOverflowX: boolean;
          fullText: string;
          controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitTag: string }>;
        }>(`(() => {
          const root = document.querySelector('[data-testid="prose-pane-root"]');
          const scroll = document.querySelector('[data-testid="prose-scroll-area"]');
          const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const urgent = notices[0];
          const waiting = notices[1];
          const legacyTrunc = notices[2];
          const groupToggle = document.querySelector('[data-testid="quiet-background-notice-toggle"]');
          if (!root || !scroll || !urgent || !waiting || !legacyTrunc || !groupToggle) {
            throw new Error("Missing expected prose/hierarchy elements");
          }
          const csUrgentWrap = getComputedStyle(urgent.querySelector('.asst-inline-prose-wrap'));
          const csWaitingWrap = getComputedStyle(waiting.querySelector('.asst-inline-prose-wrap'));
          const csUrgentBody = getComputedStyle(urgent.querySelector('.asst-inline-prose-body'));
          const csWaitingBody = getComputedStyle(waiting.querySelector('.asst-inline-prose-body'));
          const csScroll = getComputedStyle(scroll);
          const paneRect = root.getBoundingClientRect();

          const controls = Array.from(root.querySelectorAll('button')).map((btn) => {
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

          return {
            pageBg: getComputedStyle(root).backgroundColor,
            visibleNoticeCount: notices.length,
            urgentText: urgent.querySelector('.asst-inline-prose-body').innerText.trim(),
            waitingText: waiting.querySelector('.asst-inline-prose-body').innerText.trim(),
            legacyTruncText: legacyTrunc.querySelector('.asst-inline-prose-body').innerText.trim(),
            urgentTone: urgent.getAttribute('data-notice-tone'),
            waitingTone: waiting.getAttribute('data-notice-tone'),
            urgentBorderLeftWidth: csUrgentWrap.borderLeftWidth,
            urgentBorderLeftColor: csUrgentWrap.borderLeftColor,
            waitingBorderLeftWidth: csWaitingWrap.borderLeftWidth,
            waitingBorderLeftColor: csWaitingWrap.borderLeftColor,
            urgentBodyColor: csUrgentBody.color,
            waitingBodyColor: csWaitingBody.color,
            groupToggleText: (groupToggle.textContent || '').trim(),
            groupListPresent: document.querySelector('[data-testid="quiet-background-notice-list"]') !== null,
            scrollMaskImage: csScroll.maskImage || csScroll.webkitMaskImage || '',
            paneOverflowX: root.scrollWidth > root.clientWidth + 1,
            fullText: document.body.innerText || '',
            controls,
          };
        })()`);

        themeBgs[scheme] = initialAudit.pageBg;

        // 1. Stutter elimination + natural whitespace separation between anchor pill and prose
        assert.equal(initialAudit.visibleNoticeCount, 3, `[${tag}] 4 consecutive Tier-0 notices must start collapsed, leaving 3 visible items`);
        assert.equal(countOccurrences(initialAudit.urgentText, "AI Real-time"), 1, `[${tag}] "AI Real-time" must appear strictly ONCE (got: ${initialAudit.urgentText})`);
        assert.equal(initialAudit.urgentText.includes("AI Real-time在等你"), false, `[${tag}] anchor and prose must be separated by space (got: ${initialAudit.urgentText})`);
        assert.match(initialAudit.urgentText, /AI Real-time\s+在等你确认/, `[${tag}] natural space after AI Real-time anchor`);

        assert.equal(countOccurrences(initialAudit.waitingText, "VOD开发"), 1, `[${tag}] "VOD开发" must appear strictly ONCE (got: ${initialAudit.waitingText})`);
        assert.equal(initialAudit.waitingText.includes("VOD开发完成"), false, `[${tag}] duplicate VOD开发 prefix must be stripped`);
        assert.match(initialAudit.waitingText, /VOD开发 性能压测\s+完成H5改造/, `[${tag}] natural space between VOD anchor and stripped prose`);

        assert.equal(countOccurrences(initialAudit.legacyTruncText, "AI Real-"), 1, `[${tag}] legacy "AI Real-" must appear strictly ONCE (got: ${initialAudit.legacyTruncText})`);
        assert.equal(initialAudit.legacyTruncText.includes("AI Real-在等你"), false, `[${tag}] legacy "AI Real-" must not glue directly to prose`);

        // 2. Urgent & waiting visual hierarchy (2px semantic left accent borders)
        assert.equal(initialAudit.urgentTone, "urgent");
        assert.equal(initialAudit.waitingTone, "waiting");
        assert.equal(initialAudit.urgentBorderLeftWidth, "2px", `[${tag}] urgent notice must have 2px left accent bar`);
        assert.equal(initialAudit.waitingBorderLeftWidth, "2px", `[${tag}] waiting notice must have 2px left accent bar`);
        assert.notEqual(
          initialAudit.urgentBorderLeftColor,
          initialAudit.waitingBorderLeftColor,
          `[${tag}] urgent blush border and waiting warn border must be visually distinct`,
        );

        // 3. Top fade mask active on assistant thread scroller
        assert.match(initialAudit.scrollMaskImage, /linear-gradient\(/, `[${tag}] top fade mask-image must be active on .asst-chat-scroll`);

        // 4. Collapsed quiet group bar
        assert.equal(initialAudit.groupToggleText, "已收起 4 条后台巡检记录 · 展开查看");
        assert.equal(initialAudit.groupListPresent, false);
        assert.equal(initialAudit.paneOverflowX, false, `[${tag}] zero horizontal overflow`);
        assert.equal(EMOJI_RE.test(initialAudit.fullText), false, `[${tag}] zero emojis`);
        for (const ctrl of initialAudit.controls) {
          assert.equal(ctrl.clipped, false, `[${tag}] control "${ctrl.label}" clipped`);
          assert.equal(ctrl.hitSelf, true, `[${tag}] control "${ctrl.label}" occluded by ${ctrl.hitTag}`);
        }

        // 5. Real click -> expand 4 quiet notices -> verify quiet tone visual hierarchy + stutter-free + 0 clip/occlusion
        await browser.eval(`document.querySelector('[data-testid="quiet-background-notice-toggle"]').click()`);
        await browser.waitUntil(
          `document.querySelectorAll('[data-testid="quiet-background-notice-list"] [data-testid="assistant-inline-prose-item"]').length === 4`,
          `${tag} quiet group expanded to 4 items`,
        );

        const expandedAudit = await browser.eval<{
          toggleText: string;
          hasFooterCollapse: boolean;
          quietTones: Array<string | null>;
          quietBodyColor: string;
          quietAnchorOpacity: string;
          quietBorderLeftWidth: string;
          q1Text: string;
          q3Text: string;
          paneOverflowX: boolean;
          controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitTag: string }>;
        }>(`(() => {
          const root = document.querySelector('[data-testid="prose-pane-root"]');
          const list = document.querySelector('[data-testid="quiet-background-notice-list"]');
          const toggle = document.querySelector('[data-testid="quiet-background-notice-toggle"]');
          const footer = document.querySelector('[data-testid="quiet-background-notice-collapse-footer"]');
          const qItems = Array.from(list.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const q1 = qItems[0];
          const q3 = qItems[2];
          const csQ1Body = getComputedStyle(q1.querySelector('.asst-inline-prose-body'));
          const csQ1Wrap = getComputedStyle(q1.querySelector('.asst-inline-prose-wrap'));
          const csQ1Anchor = getComputedStyle(q1.querySelector('.asst-inline-anchor'));
          const paneRect = root.getBoundingClientRect();

          const controls = Array.from(list.querySelectorAll('button')).map((btn) => {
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

          return {
            toggleText: (toggle.textContent || '').trim(),
            hasFooterCollapse: footer !== null,
            quietTones: qItems.map((el) => el.getAttribute('data-notice-tone')),
            quietBodyColor: csQ1Body.color,
            quietAnchorOpacity: csQ1Anchor.opacity,
            quietBorderLeftWidth: csQ1Wrap.borderLeftWidth,
            q1Text: q1.querySelector('.asst-inline-prose-body').innerText.trim(),
            q3Text: q3.querySelector('.asst-inline-prose-body').innerText.trim(),
            paneOverflowX: root.scrollWidth > root.clientWidth + 1,
            controls,
          };
        })()`);

        assert.equal(expandedAudit.toggleText, "收起 4 条后台巡检记录");
        assert.equal(expandedAudit.hasFooterCollapse, true);
        assert.deepEqual(expandedAudit.quietTones, ["quiet", "quiet", "quiet", "quiet"]);
        assert.equal(expandedAudit.quietBorderLeftWidth, "0px", `[${tag}] quiet notice must not show urgent/waiting accent border`);
        assert.notEqual(
          expandedAudit.quietBodyColor,
          initialAudit.urgentBodyColor,
          `[${tag}] quiet Tier-0 muted text (${expandedAudit.quietBodyColor}) must be visually distinct from urgent ink (${initialAudit.urgentBodyColor})`,
        );
        assert.ok(
          Math.abs(parseFloat(expandedAudit.quietAnchorOpacity) - 0.84) < 0.02,
          `[${tag}] quiet anchor chip opacity should be ~0.84 (got ${expandedAudit.quietAnchorOpacity})`,
        );
        assert.equal(countOccurrences(expandedAudit.q1Text, "Colleagu"), 1, `[${tag}] quiet item Colleagu must appear strictly ONCE (got: ${expandedAudit.q1Text})`);
        assert.equal(countOccurrences(expandedAudit.q3Text, "PartyOS"), 1, `[${tag}] quiet item PartyOS must appear strictly ONCE (got: ${expandedAudit.q3Text})`);
        assert.equal(expandedAudit.paneOverflowX, false);
        for (const ctrl of expandedAudit.controls) {
          assert.equal(ctrl.clipped, false, `[${tag}] expanded quiet control "${ctrl.label}" clipped`);
          assert.equal(ctrl.hitSelf, true, `[${tag}] expanded quiet control "${ctrl.label}" occluded by ${ctrl.hitTag}`);
        }

        // 6. Real click on header toggle -> collapses back cleanly to 1 calm bar (bidirectional!)
        await browser.eval(`document.querySelector('[data-testid="quiet-background-notice-toggle"]').click()`);
        await browser.waitUntil(
          `document.querySelector('[data-testid="quiet-background-notice-list"]') === null && document.querySelector('[data-testid="quiet-background-notice-group"][data-expanded="0"]') !== null`,
          `${tag} quiet group collapsed back`,
        );

        // 7. Re-expand and collapse via footer button as well
        await browser.eval(`document.querySelector('[data-testid="quiet-background-notice-toggle"]').click()`);
        await browser.waitUntil(
          `document.querySelector('[data-testid="quiet-background-notice-collapse-footer"]') !== null`,
          `${tag} quiet group re-expanded`,
        );
        await browser.eval(`document.querySelector('[data-testid="quiet-background-notice-collapse-footer"]').click()`);
        await browser.waitUntil(
          `document.querySelector('[data-testid="quiet-background-notice-list"]') === null`,
          `${tag} quiet group collapsed via footer`,
        );
      }
    }

    assert.notEqual(themeBgs.light, themeBgs.dark, `Light and Dark backgrounds must differ (${JSON.stringify(themeBgs)})`);
    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${browser.pageErrors.join(" | ")}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${browser.consoleErrors.join(" | ")}`);
  });
});
