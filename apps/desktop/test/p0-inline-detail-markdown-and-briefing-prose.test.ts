/**
 * Permanent P0 Desktop Regression Suite (v0.3.46-beta.14 Track 5 — TICK-B14-HUMAN-DAILY-BRIEFING):
 * - Verifies `parseInlineMarkdownRuns` renders `**bold**`, `` `code` ``, `*italic*`, and safe
 *   `http(s)://` links while strictly rejecting `javascript:` / `data:` URLs and handling legacy
 *   truncated unclosed `**` tails cleanly.
 * - Real Vite + Real Headless Chrome (Light & Dark x Wide 1280px & Narrow 360px):
 *   Mounts BOTH (a) a full 6-paragraph Markdown calendar briefing (`notice.body` via `<RichMarkdown>`,
 *   calm non-red status dot, 0 shredded detail rows) AND (b) a legacy persisted notice whose
 *   `collapsibleDetails` contain `1. **OpenAI Pro 周额度已经耗尽...**`, `` `quota_guard` ``, a safe
 *   HTTPS link, an adversarial `javascript:` link, and a truncated unclosed `**` row -> asserts:
 *     1. ZERO literal `**` strings in rendered DOM `innerText`.
 *     2. Real `<strong>`, `<code>`, and safe `<a href="https://...">` elements rendered in `InlineDetailCard`.
 *     3. ZERO `<a href^="javascript:">` or `<a href^="data:">` elements anywhere in DOM.
 *     4. New full briefing preserves all 5 numbered items on distinct vertical lines, has 0 red
 *        `.asst-inline-dot.is-urgent` dots, and has 0 `inline-prose-detail-list` rows.
 *     5. Clicking the task anchor actually triggers `onOpenTask`; 0 clipping, 0 occlusion
 *        (`elementFromPoint`), 0 emojis, 0 console/page errors.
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
import { parseInlineMarkdownRuns } from "../src/lib/assistantInlineProse.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 20_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_OPTS = { recursive: true, force: true, maxRetries: 12, retryDelay: 80 } as const;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const HARNESS_HTML_PATH = "/__p0_b14_daily_briefing_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_b14_daily_briefing_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_b14_daily_briefing_harness.tsx");

const WIDE_VP = { width: 1280, height: 860, containerWidthPx: 720, label: "wide-1280" } as const;
const NARROW_VP = { width: 360, height: 860, containerWidthPx: 360, label: "narrow-360" } as const;

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>B14 Daily Briefing Prose & Inline Detail Markdown</title></head>
<body style="margin:0;"><div id="root"></div><script type="module" src="${HARNESS_ENTRY_URL}"></script></body></html>`;

const HARNESS_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Notice } from "@herdr-pocket/protocol";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/assistant-call.css";
import { AssistantInlineProseNotice } from "./components/AssistantInlineProseNotice";

const BASE_TS = Date.parse("2026-12-24T09:41:00+08:00");

const FULL_BRIEFING_NOTICE: Notice = {
  id: "b14-full-briefing",
  ts: BASE_TS,
  kind: "reminder",
  taskId: "task-daily-brief",
  verdict: "ok",
  triageTier: 1,
  presentation: "inline_prose",
  title: "日历任务 · 早报：行业动态与社区热帖",
  body: [
    "今天技术社区值得直接看的 5 条新动态：",
    "",
    "1. **边缘推理引擎发布低显存量化更新**，8B 模型吞吐提升约 35%，详见 [发布说明](https://pocket.example.com/news/edge-quant)。",
    "",
    "2. **云服务昨晚 500 故障复盘公开**，根因为灰度回滚顺序反转，已补双检护栏。",
    "",
    "3. **开源构建工具链上线增量校验**，通过 \`cache_digest_v2\` 降低冷启动耗时。",
    "",
    "4. **开发者讨论多模型切流实践**，优先用本地小模型承接只读检索与摘要。",
    "",
    "5. **跨端 WebView 修复深色模式闪烁**，计划随下个版本发布。",
  ].join("\\n"),
  anchors: [
    {
      id: "task",
      label: "日历任务",
      status: "done",
      targetKind: "task",
      targetId: "task-daily-brief",
      detail: "日历任务 · 早报：行业动态与社区热帖",
    },
  ],
};

const LEGACY_SHREDDED_NOTICE: Notice = {
  id: "b14-legacy-detail-md",
  ts: BASE_TS - 60_000,
  kind: "reminder",
  taskId: "task-legacy-brief",
  verdict: "ok",
  triageTier: 1,
  presentation: "inline_prose",
  title: "日历任务 · 历史归档简报",
  body: "历史归档简报摘要，保留三条明细供核查。",
  anchors: [
    {
      id: "task-legacy",
      label: "历史简报",
      status: "info",
      targetKind: "task",
      targetId: "task-legacy-brief",
    },
  ],
  collapsibleDetails: [
    {
      id: "leg-1",
      label: "进展",
      status: "info",
      summary: "1. **OpenAI Pro 周额度已经耗尽**，触发 \`quota_guard\` 冷却，详见 [配额说明](https://pocket.example.com/quota)",
    },
    {
      id: "leg-2",
      label: "详情",
      status: "info",
      summary: "点击 [安全校验](javascript:alert(1)) 不应生成脚本链接，保留纯文本标签。",
    },
    {
      id: "leg-3",
      label: "补充",
      status: "info",
      summary: "2. **社区关注流拉取受限，已自动回退只读缓存…",
    },
  ],
};

function HarnessApp() {
  const [containerWidth, setContainerWidth] = useState(720);
  const [openedTasks, setOpenedTasks] = useState<string[]>([]);

  (window as unknown as Record<string, unknown>).__B14_HARNESS__ = {
    setContainerWidth: (w: number) => setContainerWidth(w),
    getOpenedTasks: () => openedTasks,
    resetOpenedTasks: () => setOpenedTasks([]),
  };

  return (
    <div
      className="assistant-pane-root"
      data-testid="b14-pane-root"
      style={{
        width: containerWidth + "px",
        maxWidth: "100vw",
        minHeight: "100vh",
        background: "var(--page)",
        color: "var(--ink)",
        padding: containerWidth <= 380 ? "12px" : "18px 24px",
        boxSizing: "border-box",
      }}
    >
      <div className="chat-scroll asst-chat-scroll" style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
        <div data-testid="b14-full-briefing-host">
          <AssistantInlineProseNotice
            notice={FULL_BRIEFING_NOTICE}
            onOpenAgent={() => {}}
            onOpenTask={(id) => setOpenedTasks((prev) => [...prev, id ?? ""])}
          />
        </div>
        <div data-testid="b14-legacy-detail-host">
          <AssistantInlineProseNotice
            notice={LEGACY_SHREDDED_NOTICE}
            onOpenAgent={() => {}}
            onOpenTask={(id) => setOpenedTasks((prev) => [...prev, id ?? ""])}
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-b14-daily-briefing-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== HARNESS_HTML_PATH) return next();
        server
          .transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
          .then((html) => {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(html);
          })
          .catch(next);
      });
    },
    resolveId: (id) => (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE ? HARNESS_VIRTUAL_FILE : null),
    load: (id) => (id === HARNESS_VIRTUAL_FILE ? HARNESS_TSX : null),
  };
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [
    ...(process.env.CHROME_PATH ? [process.env.CHROME_PATH] : []),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  const home = os.homedir();
  for (const root of [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ]) {
    if (!root || !fs.existsSync(root)) continue;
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
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return srv.close(() => reject(new Error("Failed to bind ephemeral port")));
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
        const text = args.map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : "")).join(" ");
        this.consoleErrors.push(text || "console.error");
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<CleanCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b14-briefing-cdp-"));
    const proc = spawn(
      bin,
      [
        path.basename(bin).includes("headless-shell") ? "--headless" : "--headless=new",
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
          const parsed = Number(fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim());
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
      while (Date.now() < deadline && !pageWs) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = (targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0])?.webSocketDebuggerUrl;
        } catch {
          // retry until DevTools endpoint listens
        }
        if (!pageWs) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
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
      try { fs.rmSync(userDataDir, RM_OPTS); } catch { /* ignore */ }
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
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await this.eval(`document.documentElement.dataset.theme = ${JSON.stringify(scheme)};`);
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "readyState complete");
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown"}`);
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
    throw new Error(`Timed out waiting for: ${label} (pageErrors=${JSON.stringify(this.pageErrors)} consoleErrors=${JSON.stringify(this.consoleErrors)})`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
    } catch { /* ignore */ }
    const waitExit = () =>
      new Promise<void>((resolve) => {
        if (this.proc.exitCode !== null || this.proc.killed) return resolve();
        const timer = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        timer.unref?.();
        this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await waitExit();
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await waitExit();
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try { fs.rmSync(this.userDataDir, RM_OPTS); } catch { /* ignore */ }
  }
}

describe("P0 Track 5 Desktop: InlineDetailCard Markdown Rendering & Unshredded Multi-Paragraph Calendar Briefing", () => {
  test("parseInlineMarkdownRuns formats bold/code/https links cleanly, rejects unsafe URL schemes, and handles truncated unclosed bold", () => {
    const runs = parseInlineMarkdownRuns(
      "1. **OpenAI Pro 周额度已经耗尽**，触发 `quota_guard`，见 [配额](https://pocket.example.com/quota) 和 [拦截](javascript:alert(1))",
    );
    assert.ok(runs.some((r) => r.kind === "bold" && r.text === "OpenAI Pro 周额度已经耗尽"));
    assert.ok(runs.some((r) => r.kind === "code" && r.text === "quota_guard"));
    assert.ok(runs.some((r) => r.kind === "link" && r.text === "配额" && r.href === "https://pocket.example.com/quota"));
    assert.equal(runs.some((r) => r.href?.startsWith("javascript:")), false);
    assert.ok(runs.some((r) => r.kind === "text" && r.text === "拦截"));

    const truncatedRuns = parseInlineMarkdownRuns("2. **社区关注流拉取受限，已自动回退…");
    assert.ok(truncatedRuns.some((r) => r.kind === "bold" && r.text.includes("社区关注流拉取受限")));
    assert.equal(truncatedRuns.map((r) => r.text).join("").includes("**"), false);

    // Math expression with space after ** stays plain text
    const mathRuns = parseInlineMarkdownRuns("2 ** 3 = 8");
    assert.equal(mathRuns.map((r) => r.text).join(""), "2 ** 3 = 8");

    // QA P1-2(a): bold span containing internal single asterisk (`**2 * 3 = 6**`)
    const starInsideBold = parseInlineMarkdownRuns("结果是 **2 * 3 = 6** 且无误");
    assert.ok(starInsideBold.some((r) => r.kind === "bold" && r.text === "2 * 3 = 6"));
    assert.equal(starInsideBold.map((r) => r.text).join("").includes("**"), false);

    // QA P1-2(b): balanced parens inside https URL & zero orphan `)` after rejected javascript:alert(1)
    const wikiRuns = parseInlineMarkdownRuns("参考 [词条](https://en.wikipedia.org/wiki/Foo_(bar)) 与 [拦截](javascript:alert(1)) 结束");
    assert.ok(
      wikiRuns.some((r) => r.kind === "link" && r.text === "词条" && r.href === "https://en.wikipedia.org/wiki/Foo_(bar)"),
      "balanced parens in https URL must stay intact",
    );
    assert.equal(wikiRuns.some((r) => r.href?.startsWith("javascript:")), false);
    assert.equal(wikiRuns.map((r) => r.text).join(""), "参考 词条 与 拦截 结束", "no orphan ')' left after javascript:alert(1)");

    // QA P1-2(c): unclosed `**` in non-tail segment before link and across multiline prose
    const preLinkUnclosed = parseInlineMarkdownRuns("1. **OpenAI Pro [查看](https://pocket.example.com/status)");
    assert.ok(preLinkUnclosed.some((r) => r.kind === "bold" && r.text.includes("OpenAI Pro")));
    assert.ok(preLinkUnclosed.some((r) => r.kind === "link" && r.text === "查看" && r.href === "https://pocket.example.com/status"));
    assert.equal(preLinkUnclosed.map((r) => r.text).join("").includes("**"), false);

    const multiLineUnclosed = parseInlineMarkdownRuns("1. **截断首行\n2. **闭合次行**");
    assert.ok(multiLineUnclosed.some((r) => r.kind === "bold" && r.text === "截断首行"));
    assert.ok(multiLineUnclosed.some((r) => r.kind === "bold" && r.text === "闭合次行"));
    assert.equal(multiLineUnclosed.map((r) => r.text).join("").includes("**"), false);
  });

  test("Real Vite + Headless Chrome (Light & Dark x Wide & Narrow): 0 raw **, real strong/code/safe links, calm full briefing, 0 clipping/occlusion/errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser verification");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b14-briefing-vite-"));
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
      await vite.close();
      try { fs.rmSync(cacheDir, RM_OPTS); } catch { /* ignore */ }
    });

    await browser.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    await browser.waitUntil(
      `Boolean(document.querySelector('[data-testid="b14-full-briefing-host"] [data-testid="assistant-inline-prose-item"]'))`,
      "b14 harness mounted",
    );

    for (const scheme of ["light", "dark"] as const) {
      await browser.setColorScheme(scheme);
      for (const vp of [WIDE_VP, NARROW_VP] as const) {
        await browser.setViewport(vp.width, vp.height);
        await browser.eval(`window.__B14_HARNESS__.setContainerWidth(${vp.containerWidthPx});`);
        await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const snap = await browser.eval<{
          paneText: string;
          fullText: string;
          fullTone: string | null;
          fullAnchorStatus: string | null;
          fullUrgentDotCount: number;
          fullDetailListCount: number;
          fullStrongCount: number;
          fullCodeCount: number;
          fullListItemYs: number[];
          detailText: string;
          detailStrongTexts: string[];
          detailCodeTexts: string[];
          detailSafeLinkHrefs: string[];
          unsafeLinkCount: number;
          clippedControls: string[];
          occludedControls: string[];
          overflowX: boolean;
        }>(`(() => {
          const pane = document.querySelector('[data-testid="b14-pane-root"]');
          const fullHost = document.querySelector('[data-testid="b14-full-briefing-host"]');
          const legacyHost = document.querySelector('[data-testid="b14-legacy-detail-host"]');
          const fullItem = fullHost.querySelector('[data-testid="assistant-inline-prose-item"]');
          const detailList = legacyHost.querySelector('[data-testid="inline-prose-detail-list"]');
          const fullListItems = [...fullHost.querySelectorAll('li, p')].map((el) => Math.round(el.getBoundingClientRect().top));
          const safeLinks = [...detailList.querySelectorAll('a')].map((a) => a.getAttribute('href') || '');
          const unsafeLinks = [...pane.querySelectorAll('a')].filter((a) => {
            const href = (a.getAttribute('href') || '').trim().toLowerCase();
            return href.startsWith('javascript:') || href.startsWith('data:') || href.startsWith('vbscript:');
          });

          const clippedControls = [];
          const occludedControls = [];
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          for (const el of pane.querySelectorAll('button, a')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
              clippedControls.push((el.textContent || '').trim() + ':' + JSON.stringify({ l: r.left, r: r.right, t: r.top, b: r.bottom, vw, vh }));
              continue;
            }
            const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
            const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
              occludedControls.push((el.textContent || '').trim());
            }
          }

          return {
            paneText: pane.innerText,
            fullText: fullHost.innerText,
            fullTone: fullItem.getAttribute('data-notice-tone'),
            fullAnchorStatus: fullItem.getAttribute('data-anchor-status'),
            fullUrgentDotCount: fullHost.querySelectorAll('.asst-inline-dot.is-urgent').length,
            fullDetailListCount: fullHost.querySelectorAll('[data-testid="inline-prose-detail-list"]').length,
            fullStrongCount: fullHost.querySelectorAll('strong').length,
            fullCodeCount: fullHost.querySelectorAll('code').length,
            fullListItemYs: fullListItems,
            detailText: detailList.innerText,
            detailStrongTexts: [...detailList.querySelectorAll('strong')].map((el) => el.textContent || ''),
            detailCodeTexts: [...detailList.querySelectorAll('code')].map((el) => el.textContent || ''),
            detailSafeLinkHrefs: safeLinks,
            unsafeLinkCount: unsafeLinks.length,
            clippedControls,
            occludedControls,
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        })()`);

        const tag = `${scheme}/${vp.label}`;
        assert.equal(snap.paneText.includes("**"), false, `${tag}: rendered DOM must contain 0 literal ** strings`);
        assert.equal(EMOJI_RE.test(snap.paneText), false, `${tag}: rendered DOM must contain 0 emojis`);
        assert.equal(snap.unsafeLinkCount, 0, `${tag}: must render 0 javascript:/data: links`);
        assert.equal(snap.overflowX, false, `${tag}: zero horizontal overflow`);
        assert.deepEqual(snap.clippedControls, [], `${tag}: zero clipped buttons/links`);
        assert.deepEqual(snap.occludedControls, [], `${tag}: zero occluded buttons/links`);

        // Full briefing assertions
        assert.equal(snap.fullTone, "normal", `${tag}: normal calendar briefing tone must be calm normal`);
        assert.equal(snap.fullAnchorStatus, "done", `${tag}: normal calendar briefing status must be calm done`);
        assert.equal(snap.fullUrgentDotCount, 0, `${tag}: 0 red urgent dots on normal calendar briefing`);
        assert.equal(snap.fullDetailListCount, 0, `${tag}: 0 shredded detail lists on new full briefing`);
        assert.ok(snap.fullStrongCount >= 5, `${tag}: all 5 bold items rendered as real <strong>`);
        assert.ok(snap.fullCodeCount >= 1, `${tag}: inline code rendered as real <code>`);
        assert.ok(new Set(snap.fullListItemYs).size >= 5, `${tag}: multi-item briefing must occupy distinct vertical lines`);
        for (const snippet of [
          "边缘推理引擎发布低显存量化更新",
          "云服务昨晚 500 故障复盘公开",
          "开源构建工具链上线增量校验",
          "开发者讨论多模型切流实践",
          "跨端 WebView 修复深色模式闪烁",
        ]) {
          assert.ok(snap.fullText.includes(snippet), `${tag}: full briefing must include "${snippet}"`);
        }

        // Legacy persisted InlineDetailCard assertions
        assert.equal(snap.detailText.includes("**"), false, `${tag}: legacy InlineDetailCard must contain 0 raw **`);
        assert.ok(
          snap.detailStrongTexts.some((s) => s.includes("OpenAI Pro 周额度已经耗尽")),
          `${tag}: legacy detail bold headline must render in <strong>`,
        );
        assert.ok(
          snap.detailStrongTexts.some((s) => s.includes("社区关注流拉取受限")),
          `${tag}: legacy truncated unclosed bold must still render cleanly in <strong>`,
        );
        assert.ok(snap.detailCodeTexts.includes("quota_guard"), `${tag}: legacy detail inline code must render in <code>`);
        assert.ok(
          snap.detailSafeLinkHrefs.includes("https://pocket.example.com/quota"),
          `${tag}: safe https link must render cleanly in InlineDetailCard`,
        );
        assert.equal(snap.detailText.includes("javascript:"), false, `${tag}: unsafe scheme text must not leak`);
      }
    }

    // End-to-end click test on calendar task anchor button
    await browser.setViewport(WIDE_VP.width, WIDE_VP.height);
    await browser.eval("window.__B14_HARNESS__.resetOpenedTasks();");
    await browser.eval(
      `document.querySelector('[data-testid="b14-full-briefing-host"] [data-testid="inline-prose-anchor"]').click();`,
    );
    const opened = await browser.eval<string[]>("window.__B14_HARNESS__.getOpenedTasks()");
    assert.deepEqual(opened, ["task-daily-brief"]);

    assert.deepEqual(browser.consoleErrors, [], "zero console errors");
    assert.deepEqual(browser.pageErrors, [], "zero uncaught page errors");
  });
});
