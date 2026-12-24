/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite:
 * Scan-First Inline QR & Feishu Personal OAuth UX inside `<ConnectorSetupCard />`.
 *
 * Covers across Light + Dark themes and Wide (1280x800) + Narrow (540x720) viewports:
 * 1. Pre-warmed Feishu card renders on frame 0 with:
 *    - 0 visible `<input>` elements (raw App ID / App Secret hidden by default)
 *    - Primary 1-click CTA `前往飞书一键授权` opening official URL via `onOpenExternalUrl`
 *    - Genuine scannable SVG QR (`[data-testid="connector-inline-qr-svg"]`) decoded via `jsqr`
 *      directly back to the exact official Feishu HTTPS URL!
 *    - Feishu `只读` / `读写（发送前确认）` & `机器人接入` / `个人身份授权` switches
 * 2. Historical expired card performs 0 automatic `/start` calls on mount, shows `刷新授权链接`,
 *    and clicking refresh hits `/pocket/v1/assistant/social/provision/start`, renders fresh SVG QR,
 *    polls to `connected`, and transitions card automatically to `已连接`.
 * 3. Bidirectional reversible toggle `手动填凭证` <-> `收起手动填凭证` reveals/hides Vault form.
 * 4. All 5 IM platforms (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) hide manual secrets by default.
 * 5. Strict UI/UX gate: 0 viewport clipping, 0 horizontal overflow, 0 `elementFromPoint` occlusion,
 *    0 native `<select>`, 0 Emoji, 0 console/page errors.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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

const HARNESS_HTML_PATH = "/__p0_im_inline_qr_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_im_inline_qr_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_im_inline_qr_harness.tsx");

const PREWARM_FEISHU_URL = "https://open.feishu.cn/page/launcher?code=prewarm_frame0";
const REFRESHED_FEISHU_URL = "https://open.feishu.cn/page/launcher?code=refreshed_ok";
const USER_OAUTH_FEISHU_URL = "https://accounts.feishu.cn/oauth/device?user_code=XYZW-9988";

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ConnectorSetupCard Scan-First Inline QR Acceptance</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import jsQR from "jsqr";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/connector-setup-card.css";
import {
  CONNECTOR_QR_IM_KINDS,
  CONNECTOR_SETUP_TEMPLATES,
  sanitizeConnectorSetupCard,
  type ConnectorSetupCardPayload,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import { ToastProvider } from "./components/PocketUI";
import { ConnectorSetupCard } from "./components/ConnectorSetupCard";
import { resetInlineQrAutoInitGuard } from "./components/ConnectorInlineQrPanel";
import { publishConnectorReadyEvent, resetConnectorReadyClientState } from "./lib/connectorSetupClient";

const PREWARM_URL = ${JSON.stringify(PREWARM_FEISHU_URL)};
const ONE_HOUR_MS = 60 * 60_000;
const FIVE_MIN_MS = 5 * 60_000;

function makePrewarmedFeishuCard(setupId = "csetup_feishu_prewarm_1"): ConnectorSetupCardPayload {
  const now = Date.now();
  const tpl = CONNECTOR_SETUP_TEMPLATES.feishu;
  return sanitizeConnectorSetupCard({
    setupId,
    connectorKind: "feishu",
    title: tpl.title,
    reason: "需要接入飞书以查看并回复工作消息",
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: "qr",
    qrPlatform: "feishu",
    provisionAttemptId: "sp_prewarm_feishu_1",
    qrUrl: PREWARM_URL,
    qrExpiresAt: now + FIVE_MIN_MS,
    authScopesMode: "read_only",
    supportsUserOAuth: true,
    status: "pending",
    createdAt: now,
    resumeTask: "查一下飞书最新工作消息",
  });
}

function makeExpiredHistoricalFeishuCard(): ConnectorSetupCardPayload {
  const past = Date.now() - ONE_HOUR_MS;
  const tpl = CONNECTOR_SETUP_TEMPLATES.feishu;
  return sanitizeConnectorSetupCard({
    setupId: "csetup_feishu_expired_hist",
    connectorKind: "feishu",
    title: tpl.title,
    reason: "历史会话中的飞书接入卡片",
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: "qr",
    qrPlatform: "feishu",
    provisionAttemptId: "sp_expired_hist_1",
    qrUrl: PREWARM_URL,
    qrExpiresAt: past + FIVE_MIN_MS,
    authScopesMode: "read_only",
    supportsUserOAuth: true,
    status: "pending",
    createdAt: past,
  });
}

function makeImCard(kind: SocialQrPlatform): ConnectorSetupCardPayload {
  const now = Date.now();
  const tpl = CONNECTOR_SETUP_TEMPLATES[kind];
  const sampleUrls: Record<SocialQrPlatform, string> = {
    feishu: PREWARM_URL,
    wecom: "https://work.weixin.qq.com/ai/qc/scan?scode=demo",
    dingtalk: "https://login.dingtalk.com/qr?c=demo",
    qq: "https://q.qq.com/qqbot/connect.html?task_id=demo",
    wechat: "https://weixin.qq.com/x/demo_qr",
  };
  return sanitizeConnectorSetupCard({
    setupId: \`csetup_im_\${kind}\`,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: "qr",
    qrPlatform: kind,
    provisionAttemptId: \`sp_prewarm_\${kind}\`,
    qrUrl: sampleUrls[kind],
    qrExpiresAt: now + FIVE_MIN_MS,
    ...(tpl.authScopesMode ? { authScopesMode: tpl.authScopesMode } : {}),
    ...(tpl.supportsUserOAuth ? { supportsUserOAuth: true } : {}),
    status: "pending",
    createdAt: now,
  });
}

function HarnessApp() {
  const [apiBase, setApiBase] = useState("");
  const [mode, setMode] = useState<"feishu_pair" | "all_5_im">("feishu_pair");
  const [resetSeq, setResetSeq] = useState(0);
  const [prewarmCard, setPrewarmCard] = useState<ConnectorSetupCardPayload>(() => makePrewarmedFeishuCard());
  const [expiredCard, setExpiredCard] = useState<ConnectorSetupCardPayload>(() => makeExpiredHistoricalFeishuCard());
  const openedUrls = useMemo<string[]>(() => [], [resetSeq]);

  const qrApiOptions = useMemo(() => ({ serverOverride: apiBase, tokenOverride: "desktop-qr-tok" }), [apiBase]);

  (window as unknown as Record<string, unknown>).__IM_QR_HARNESS__ = {
    setApiBase: (u: string) => setApiBase(u),
    setMode: (m: "feishu_pair" | "all_5_im") => setMode(m),
    setTheme: (theme: "light" | "dark") => document.documentElement.setAttribute("data-theme", theme),
    getOpenedUrls: () => [...openedUrls],
    resetAll: () => {
      resetConnectorReadyClientState();
      resetInlineQrAutoInitGuard();
      setPrewarmCard(makePrewarmedFeishuCard());
      setExpiredCard(makeExpiredHistoricalFeishuCard());
      setResetSeq((n) => n + 1);
    },
    emitReadyForSetup: (setupId: string) => {
      publishConnectorReadyEvent({
        connectorId: "conn_feishu_live_1",
        connectorKind: "feishu",
        setupIds: [setupId],
        unlockedTools: ["reply_feishu_dm", "reply_feishu_group"],
        configuredVia: "inline_card",
        readyAt: Date.now(),
        label: "飞书",
      });
    },
    decodeRenderedQrSvg: async (selector: string): Promise<string | null> => {
      const svg = document.querySelector(selector);
      if (!svg) return null;
      const xml = new XMLSerializer().serializeToString(svg);
      const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("failed to load qr svg image"));
          img.src = blobUrl;
        });
        const canvas = document.createElement("canvas");
        canvas.width = 240;
        canvas.height = 240;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, 240, 240);
        ctx.drawImage(img, 0, 0, 240, 240);
        const imgData = ctx.getImageData(0, 0, 240, 240);
        const decoded = jsQR(imgData.data, imgData.width, imgData.height);
        return decoded?.data ?? null;
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    },
  };

  return (
    <ToastProvider>
      <div
        key={resetSeq}
        style={{
          minHeight: "100vh",
          boxSizing: "border-box",
          padding: 16,
          background: "var(--page)",
          display: "flex",
          flexDirection: "column",
          gap: 16,
          alignItems: "flex-start",
        }}
      >
        {mode === "feishu_pair" ? (
          <>
            <ConnectorSetupCard
              card={prewarmCard}
              onCardUpdated={setPrewarmCard}
              qrApiOptions={qrApiOptions}
              qrPollIntervalMs={60}
              onOpenExternalUrl={(u) => { openedUrls.push(u); }}
              onOpenSettings={() => {}}
            />
            <ConnectorSetupCard
              card={expiredCard}
              onCardUpdated={setExpiredCard}
              qrApiOptions={qrApiOptions}
              qrPollIntervalMs={60}
              onOpenExternalUrl={(u) => { openedUrls.push(u); }}
            />
          </>
        ) : (
          CONNECTOR_QR_IM_KINDS.map((kind) => (
            <ConnectorSetupCard
              key={kind}
              card={makeImCard(kind)}
              qrApiOptions={qrApiOptions}
              qrPollIntervalMs={60_000}
              onOpenExternalUrl={(u) => { openedUrls.push(u); }}
            />
          ))
        )}
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-im-inline-qr-harness",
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
      if (!addr || typeof addr !== "object") { srv.close(() => reject(new Error("port error"))); return; }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable");
  const home = os.homedir();
  const pwRoots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")].filter((p): p is string => Boolean(p));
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
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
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
        const d = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(d?.exception?.description || d?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args) ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ") : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-im-qr-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [isHeadlessShell ? "--headless" : "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stderr = "";
        const finish = (err: Error | null, val?: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err);
          else resolve(val!);
        };
        const timer = setTimeout(() => finish(new Error(`Chrome boot timeout (${stderr.slice(0, 300)})`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const f = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(n) && n > 0) finish(null, n);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited (${code})`)));
      });
      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS) });
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (target?.webSocketDebuggerUrl) { pageWs = target.webSocketDebuggerUrl; break; }
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target");
      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("CDP WS timeout")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("CDP WS error")); }, { once: true });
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
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timeout`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const ready = await this.evalJson<boolean>(`Boolean(window.__IM_QR_HARNESS__ && document.querySelector('[data-testid="connector-inline-qr-panel"]'))`);
      if (ready) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error("IM QR harness did not mount in time");
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => { try { this.proc.kill("SIGKILL"); } catch { /* ignore */ } resolve(); }, CHROME_CLOSE_GRACE_MS);
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
    }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

describe("P0 Desktop Real Browser: Scan-First Inline QR & Feishu OAuth UX (Wide+Narrow x Light+Dark)", () => {
  test("verifies zero-click pre-warmed CTA + scannable SVG QR decode, expired anti-spam guard, bidirectional manual toggle, and 0 clipping/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    let startCalls = 0;
    let userOAuthStartCalls = 0;
    let pollCounts: Record<string, number> = {};

    const apiServer = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/pocket/v1/assistant/social/provision/start") {
        startCalls += 1;
        const id = `sp_refreshed_${startCalls}`;
        pollCounts[id] = 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id,
          platform: "feishu",
          status: "pending",
          qrUrl: REFRESHED_FEISHU_URL,
          instruction: "请用手机飞书扫一扫或点击按钮确认",
          statusText: "等待确认…",
          createdAt: Date.now(),
          expiresAt: Date.now() + 300_000,
        }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/pocket/v1/assistant/social/provision/")) {
        const id = decodeURIComponent(url.slice("/pocket/v1/assistant/social/provision/".length));
        pollCounts[id] = (pollCounts[id] ?? 0) + 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (id.startsWith("sp_refreshed_") && pollCounts[id]! >= 2) {
          res.end(JSON.stringify({
            id,
            platform: "feishu",
            status: "connected",
            instruction: "已接入飞书",
            statusText: "已成功接入「飞书」",
            createdAt: Date.now() - 1000,
            expiresAt: Date.now() + 300_000,
            connectorId: "conn_feishu_refreshed_1",
            connectorLabel: "飞书",
          }));
          return;
        }
        res.end(JSON.stringify({
          id,
          platform: "feishu",
          status: "pending",
          qrUrl: id.startsWith("sp_refreshed_") ? REFRESHED_FEISHU_URL : PREWARM_FEISHU_URL,
          instruction: "等待确认",
          statusText: "等待确认…",
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 300_000,
        }));
        return;
      }
      if (req.method === "POST" && url === "/pocket/v1/assistant/feishu/user-oauth/start") {
        userOAuthStartCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: `fuo_test_${userOAuthStartCalls}`,
          region: "feishu",
          permissionMode: "read_only",
          status: "pending",
          verificationUrl: USER_OAUTH_FEISHU_URL,
          userCode: "XYZW-9988",
          instruction: "请点击按钮或扫码确认个人授权",
          statusText: "等待在飞书中确认个人授权…",
          createdAt: Date.now(),
          expiresAt: Date.now() + 300_000,
        }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/pocket/v1/assistant/feishu/user-oauth/")) {
        const id = decodeURIComponent(url.slice("/pocket/v1/assistant/feishu/user-oauth/".length));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id,
          region: "feishu",
          permissionMode: "read_only",
          status: "pending",
          verificationUrl: USER_OAUTH_FEISHU_URL,
          instruction: "等待确认",
          statusText: "等待在飞书中确认个人授权…",
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 300_000,
        }));
        return;
      }
      if (req.method === "POST" && url.endsWith("/cancel")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    const apiPort = await reserveLoopbackPort();
    await new Promise<void>((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
    t.after(() => { apiServer.closeAllConnections(); apiServer.close(); });

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-im-qr-"));
    const vitePort = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();
    t.after(async () => {
      await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
    });

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    t.after(async () => { await cdp.close(); });

    await cdp.setViewport(1280, 800);
    await cdp.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    await cdp.evalJson(`window.__IM_QR_HARNESS__.setApiBase(${JSON.stringify(`http://127.0.0.1:${apiPort}/pocket/`)})`);

    const combos: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
      { theme: "light", width: 1280, height: 800 },
      { theme: "dark", width: 1280, height: 800 },
      { theme: "light", width: 540, height: 720 },
      { theme: "dark", width: 540, height: 720 },
    ];

    for (const combo of combos) {
      startCalls = 0;
      userOAuthStartCalls = 0;
      pollCounts = {};
      await cdp.setViewport(combo.width, combo.height);
      await cdp.evalJson(`(() => { window.__IM_QR_HARNESS__.setMode("feishu_pair"); window.__IM_QR_HARNESS__.setTheme(${JSON.stringify(combo.theme)}); window.__IM_QR_HARNESS__.resetAll(); return true; })()`);
      await new Promise((r) => setTimeout(r, 80));

      // 1. Frame-0 scan-first check: 0 inputs, primary CTA + real scannable SVG QR decoded by jsQR, 0 /start spam on expired card!
      const frame0 = await cdp.evalJson<{
        prewarmInputCount: number;
        expiredInputCount: number;
        prewarmPrimaryText: string;
        expiredPrimaryText: string;
        expiredHasQrSvg: boolean;
        decodedPrewarmQr: string | null;
        hasNativeSelect: boolean;
        hasEmoji: boolean;
        overflowX: boolean;
        clipped: string[];
        occluded: string[];
      }>(`(async () => {
        const pre = document.querySelector('[data-setup-id="csetup_feishu_prewarm_1"]');
        const exp = document.querySelector('[data-setup-id="csetup_feishu_expired_hist"]');
        const decodedPrewarmQr = await window.__IM_QR_HARNESS__.decodeRenderedQrSvg('[data-setup-id="csetup_feishu_prewarm_1"] [data-testid="connector-inline-qr-svg"]');
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const clipped = [];
        const occluded = [];
        for (const el of Array.from(pre.querySelectorAll('button, input'))) {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (rect.left < -0.5 || rect.right > vw + 0.5 || rect.top < -0.5 || rect.bottom > vh + 0.5) {
            clipped.push(el.getAttribute('data-testid') || el.tagName);
          }
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (!hit || (hit !== el && !el.contains(hit))) {
            occluded.push((el.getAttribute('data-testid') || el.tagName) + '->' + (hit ? hit.tagName : 'null'));
          }
        }
        return {
          prewarmInputCount: pre.querySelectorAll('input').length,
          expiredInputCount: exp.querySelectorAll('input').length,
          prewarmPrimaryText: (pre.querySelector('[data-testid="connector-inline-qr-primary"]')?.textContent || '').trim(),
          expiredPrimaryText: (exp.querySelector('[data-testid="connector-inline-qr-primary"]')?.textContent || '').trim(),
          expiredHasQrSvg: Boolean(exp.querySelector('[data-testid="connector-inline-qr-svg"]')),
          decodedPrewarmQr,
          hasNativeSelect: document.querySelectorAll('select').length > 0,
          hasEmoji: /\\p{Extended_Pictographic}/u.test(document.body.innerText),
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          clipped,
          occluded,
        };
      })()`);

      assert.equal(frame0.prewarmInputCount, 0, `${combo.theme}@${combo.width}: default Feishu card must hide all manual inputs`);
      assert.equal(frame0.expiredInputCount, 0);
      assert.equal(frame0.prewarmPrimaryText, "前往飞书一键授权");
      assert.equal(frame0.expiredPrimaryText, "刷新授权链接");
      assert.equal(frame0.expiredHasQrSvg, false);
      assert.equal(startCalls, 0, "historical expired card MUST NOT auto-call /start on mount");
      assert.equal(frame0.decodedPrewarmQr, PREWARM_FEISHU_URL, "rendered SVG QR must decode via jsQR back to exact official Feishu URL");
      assert.equal(frame0.hasNativeSelect, false);
      assert.equal(frame0.hasEmoji, false);
      assert.equal(frame0.overflowX, false, `${combo.theme}@${combo.width}: horizontal overflow`);
      assert.deepEqual(frame0.clipped, [], `${combo.theme}@${combo.width}: clipped controls`);
      assert.deepEqual(frame0.occluded, [], `${combo.theme}@${combo.width}: occluded controls`);

      // 2. Click 1-click primary CTA -> opens official URL immediately; toggle manual form bidirectionally;
      //    refresh expired card -> renders new QR -> polls to connected -> flips to 已连接!
      const flow = await cdp.evalJson<{
        openedAfterClick: string[];
        inputsAfterExpand: number;
        secretInputType: string;
        inputsAfterCollapse: number;
        userOAuthQrDecoded: string | null;
        expiredStatusAfterPoll: string;
        prewarmStatusAfterReadyEvent: string;
      }>(`(async () => {
        const pre = document.querySelector('[data-setup-id="csetup_feishu_prewarm_1"]');
        const exp = document.querySelector('[data-setup-id="csetup_feishu_expired_hist"]');

        // 1-click primary CTA opens pre-warmed URL immediately
        pre.querySelector('[data-testid="connector-inline-qr-primary"]').click();
        await new Promise((r) => setTimeout(r, 30));
        const openedAfterClick = window.__IM_QR_HARNESS__.getOpenedUrls();

        // Bidirectional manual credentials toggle
        const toggleBtn = pre.querySelector('[data-testid="connector-setup-toggle-manual"]');
        toggleBtn.click();
        await new Promise((r) => setTimeout(r, 30));
        const inputsAfterExpand = pre.querySelectorAll('input').length;
        const secretInputType = pre.querySelector('[data-testid="connector-setup-field-appSecret"]')?.type || '';
        toggleBtn.click();
        await new Promise((r) => setTimeout(r, 30));
        const inputsAfterCollapse = pre.querySelectorAll('input').length;

        // Switch prewarm card to Feishu Personal OAuth -> wait deterministically for OAuth QR URL to appear
        pre.querySelector('[data-testid="connector-feishu-identity-user"]').click();
        {
          const dl = Date.now() + 3000;
          while (Date.now() < dl) {
            const svgEl = pre.querySelector('[data-testid="connector-inline-qr-svg"]');
            if (svgEl?.getAttribute('data-qr-url') === ${JSON.stringify(USER_OAUTH_FEISHU_URL)}) break;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        const userOAuthQrDecoded = await window.__IM_QR_HARNESS__.decodeRenderedQrSvg('[data-setup-id="csetup_feishu_prewarm_1"] [data-testid="connector-inline-qr-svg"]');

        // Refresh expired historical card -> polls mock server -> auto-transitions to connected!
        exp.querySelector('[data-testid="connector-inline-qr-refresh"]').click();
        {
          const dl = Date.now() + 3000;
          while (Date.now() < dl && exp.getAttribute('data-status') !== 'connected') {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        const expiredStatusAfterPoll = exp.getAttribute('data-status') || '';

        // Emit WS connector_ready on prewarm card -> auto-transitions to connected!
        window.__IM_QR_HARNESS__.emitReadyForSetup('csetup_feishu_prewarm_1');
        {
          const dl = Date.now() + 3000;
          while (Date.now() < dl && pre.getAttribute('data-status') !== 'connected') {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        const prewarmStatusAfterReadyEvent = pre.getAttribute('data-status') || '';

        return {
          openedAfterClick, inputsAfterExpand, secretInputType, inputsAfterCollapse,
          userOAuthQrDecoded, expiredStatusAfterPoll, prewarmStatusAfterReadyEvent,
        };
      })()`);

      assert.deepEqual(flow.openedAfterClick, [PREWARM_FEISHU_URL]);
      assert.ok(flow.inputsAfterExpand >= 2, "expanding manual toggle must reveal App ID + App Secret inputs");
      assert.equal(flow.secretInputType, "password");
      assert.equal(flow.inputsAfterCollapse, 0, "collapsing manual toggle must restore 0-input view");
      assert.equal(flow.userOAuthQrDecoded, USER_OAUTH_FEISHU_URL);
      assert.equal(flow.expiredStatusAfterPoll, "connected");
      assert.equal(flow.prewarmStatusAfterReadyEvent, "connected");
      assert.equal(startCalls, 1, "refresh click must trigger exactly 1 /start call");
      assert.equal(userOAuthStartCalls, 1);
    }

    // 3. Verify all 5 IM platforms render scan-first view with 0 manual inputs & exact platform CTA labels
    await cdp.setViewport(1280, 800);
    await cdp.evalJson(`(() => { window.__IM_QR_HARNESS__.setTheme("light"); window.__IM_QR_HARNESS__.setMode("all_5_im"); return true; })()`);
    await new Promise((r) => setTimeout(r, 60));
    const all5 = await cdp.evalJson<Array<{ kind: string; inputs: number; cta: string; hasQr: boolean }>>(`(() => {
      return ["feishu", "wecom", "dingtalk", "qq", "wechat"].map((kind) => {
        const el = document.querySelector(\`[data-setup-id="csetup_im_\${kind}"]\`);
        return {
          kind,
          inputs: el.querySelectorAll('input').length,
          cta: (el.querySelector('[data-testid="connector-inline-qr-primary"]')?.textContent || '').trim(),
          hasQr: Boolean(el.querySelector('[data-testid="connector-inline-qr-svg"]')),
        };
      });
    })()`);
    assert.deepEqual(all5, [
      { kind: "feishu", inputs: 0, cta: "前往飞书一键授权", hasQr: true },
      { kind: "wecom", inputs: 0, cta: "前往企业微信一键授权", hasQr: true },
      { kind: "dingtalk", inputs: 0, cta: "前往钉钉一键授权", hasQr: true },
      { kind: "qq", inputs: 0, cta: "前往 QQ 一键授权", hasQr: true },
      { kind: "wechat", inputs: 0, cta: "微信扫码一键授权", hasQr: true },
    ]);

    assert.deepEqual(cdp.pageErrors, [], `uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `console errors: ${cdp.consoleErrors.join("; ")}`);
  });
});
