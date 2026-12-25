/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite:
 * All-Connectors Zero-Friction Quick-Auth Cards (`<ConnectorSetupCard />` + `<ConnectorQuickAuthPanel />`)
 * across Light + Dark themes and Wide (1280x800) + Narrow (540x720) viewports:
 * 1. GitHub Device Flow card: Frame-0 bold copyable `WDJB-MJHT` code, primary pink CTA `前往 GitHub 一键授权`,
 *    live polling -> `connected` with Chinese capability label `读取 GitHub 仓库与 Issue` (0 raw tool IDs),
 *    plus `status === "cancelled"` stops polling cleanly.
 * 2. RSS Auto-Discover card: single website URL box + `自动识别并接入` -> live loopback `/discover` -> `connected`.
 * 3. Managed Webhook 1-Click card: 0 manual inputs on Frame 0, `一键生成并启用 Webhook` -> `connected` with
 *    real `/v1/assistant/webhooks/:hookId` URL + one-time copyable signing secret (0 raw secret in persisted card)
 *    + persisted non-secret `webhookUrl` survives card remount!
 * 4. Email & Calendar Preset Chips cards: 0 manual inputs on Frame 0; clicking Email `QQ 邮箱` unfolds manual form
 *    with endpoint pre-filled (bidirectionally collapsible); clicking Calendar `iCloud 日历` shows official
 *    subscription link WITHOUT expanding broken manual form; zero `CalDAV`/`ICS`/`AES-256` dev jargon!
 * 5. Strict UI/UX gate: 0 viewport clipping, 0 horizontal overflow, 0 `elementFromPoint` occlusion,
 *    0 native `<select>`, 0 Emoji, 0 console errors, 0 uncaught page errors.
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
const HARNESS_POLL_MS = 60;
const HARNESS_SETTLE_MS = 90;
const WIDE_VIEWPORT_W = 1_280;
const WIDE_VIEWPORT_H = 800;
const NARROW_VIEWPORT_W = 540;
const NARROW_VIEWPORT_H = 720;
const MOCK_ATTEMPT_TTL_MS = 900_000;
const MOCK_WEBHOOK_SECRET = "whsec_browser_test_0123456789abcdef0123456789abcdef";

const HARNESS_HTML_PATH = "/__p0_all_connectors_qa_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_all_connectors_qa_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_all_connectors_qa_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>All Connectors Quick-Auth Real Browser Acceptance</title>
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
import "./styles/connector-setup-card.css";
import {
  CONNECTOR_SETUP_TEMPLATES,
  GITHUB_DEVICE_VERIFY_URL,
  getConnectorQuickAuthMeta,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
} from "@herdr-pocket/protocol";
import { ToastProvider } from "./components/PocketUI";
import { ConnectorSetupCard } from "./components/ConnectorSetupCard";
import { resetConnectorReadyClientState } from "./lib/connectorSetupClient";

const MOCK_TTL_MS = ${MOCK_ATTEMPT_TTL_MS};
const POLL_MS = ${HARNESS_POLL_MS};

function makeQuickCard(kind: AssistantConnectorKind, setupId: string, attemptId = "cqa_browser_gh_1"): ConnectorSetupCardPayload {
  const now = Date.now();
  const tpl = CONNECTOR_SETUP_TEMPLATES[kind];
  const meta = getConnectorQuickAuthMeta(kind);
  return sanitizeConnectorSetupCard({
    setupId,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind),
    quickAuthActionLabel: meta.quickAuthActionLabel,
    ...(meta.quickAuthUrl ? { quickAuthUrl: meta.quickAuthUrl } : {}),
    ...(meta.quickAuthPresets?.length ? { quickAuthPresets: meta.quickAuthPresets } : {}),
    ...(kind === "github"
      ? {
          quickAuthUrl: GITHUB_DEVICE_VERIFY_URL,
          deviceUserCode: "WDJB-MJHT",
          quickAuthAttemptId: attemptId,
          quickAuthExpiresAt: now + MOCK_TTL_MS,
        }
      : {}),
    status: "pending",
    createdAt: now,
  });
}

function HarnessApp() {
  const [apiBase, setApiBase] = useState("");
  const [resetSeq, setResetSeq] = useState(0);
  const [whRemountKey, setWhRemountKey] = useState(0);
  const [ghCard, setGhCard] = useState<ConnectorSetupCardPayload>(() => makeQuickCard("github", "csetup_qa_gh"));
  const [rssCard, setRssCard] = useState<ConnectorSetupCardPayload>(() => makeQuickCard("rss", "csetup_qa_rss"));
  const [whCard, setWhCard] = useState<ConnectorSetupCardPayload>(() => makeQuickCard("webhook", "csetup_qa_wh"));
  const [emailCard, setEmailCard] = useState<ConnectorSetupCardPayload>(() => makeQuickCard("email", "csetup_qa_email"));
  const [calCard, setCalCard] = useState<ConnectorSetupCardPayload>(() => makeQuickCard("calendar", "csetup_qa_cal"));
  const openedUrls = useMemo<string[]>(() => [], [resetSeq]);
  const apiOptions = useMemo(() => ({ serverOverride: apiBase, tokenOverride: "desktop-qa-tok" }), [apiBase]);

  (window as unknown as Record<string, unknown>).__ALL_QA_HARNESS__ = {
    setApiBase: (u: string) => setApiBase(u),
    setTheme: (theme: "light" | "dark") => document.documentElement.setAttribute("data-theme", theme),
    getOpenedUrls: () => [...openedUrls],
    getWhCard: () => whCard,
    remountWebhookCard: () => setWhRemountKey((n) => n + 1),
    mountCancelledGithubCard: () => {
      setGhCard(makeQuickCard("github", "csetup_qa_gh_cancel", "cqa_browser_gh_cancel"));
      setResetSeq((n) => n + 1);
    },
    resetAll: () => {
      resetConnectorReadyClientState();
      setGhCard(makeQuickCard("github", "csetup_qa_gh"));
      setRssCard(makeQuickCard("rss", "csetup_qa_rss"));
      setWhCard(makeQuickCard("webhook", "csetup_qa_wh"));
      setEmailCard(makeQuickCard("email", "csetup_qa_email"));
      setCalCard(makeQuickCard("calendar", "csetup_qa_cal"));
      setWhRemountKey(0);
      setResetSeq((n) => n + 1);
    },
  };

  const handleOpen = (u: string) => { openedUrls.push(u); };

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
        <ConnectorSetupCard card={ghCard} onCardUpdated={setGhCard} qrApiOptions={apiOptions} qrPollIntervalMs={POLL_MS} onOpenExternalUrl={handleOpen} />
        <ConnectorSetupCard card={rssCard} onCardUpdated={setRssCard} qrApiOptions={apiOptions} qrPollIntervalMs={POLL_MS} onOpenExternalUrl={handleOpen} />
        <ConnectorSetupCard key={whRemountKey} card={whCard} onCardUpdated={setWhCard} qrApiOptions={apiOptions} qrPollIntervalMs={POLL_MS} onOpenExternalUrl={handleOpen} />
        <ConnectorSetupCard card={emailCard} onCardUpdated={setEmailCard} qrApiOptions={apiOptions} qrPollIntervalMs={POLL_MS} onOpenExternalUrl={handleOpen} />
        <ConnectorSetupCard card={calCard} onCardUpdated={setCalCard} qrApiOptions={apiOptions} qrPollIntervalMs={POLL_MS} onOpenExternalUrl={handleOpen} />
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-all-connectors-qa-harness",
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-all-qa-cdp-"));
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
      const ready = await this.evalJson<boolean>(`Boolean(window.__ALL_QA_HARNESS__ && document.querySelectorAll('[data-testid="connector-quick-auth-panel"]').length === 5)`);
      if (ready) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error("All-connectors Quick-Auth harness did not mount in time");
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

describe("P0 Desktop Real Browser: All-Connectors Zero-Friction Quick-Auth Cards (Light+Dark x Wide+Narrow)", () => {
  test("verifies GitHub Device Flow (+ cancelled poll stop), RSS auto-discover, Managed Webhook (persisted URL + one-time secret), Email & Calendar presets, and 0 clipping/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    let ghPollCount = 0;
    let ghCancelPollCount = 0;
    let allowGhConnect = false;

    const apiServer = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
        if (req.method === "GET" && url.startsWith("/pocket/v1/assistant/connectors/quick-auth/cqa_browser_gh_cancel")) {
          ghCancelPollCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "cqa_browser_gh_cancel",
            connectorKind: "github",
            mode: "device_flow",
            status: "cancelled",
            instruction: "已取消",
            statusText: "已取消本次快捷授权",
            createdAt: Date.now() - 1_000,
            expiresAt: Date.now() + MOCK_ATTEMPT_TTL_MS,
          }));
          return;
        }
        if (req.method === "GET" && url.startsWith("/pocket/v1/assistant/connectors/quick-auth/cqa_browser_gh_1")) {
          ghPollCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          if (allowGhConnect && ghPollCount >= 2) {
            res.end(JSON.stringify({
              id: "cqa_browser_gh_1",
              connectorKind: "github",
              mode: "device_flow",
              status: "connected",
              instruction: "已授权",
              statusText: "GitHub 已一键授权并自动恢复任务",
              createdAt: Date.now() - 1_000,
              expiresAt: Date.now() + MOCK_ATTEMPT_TTL_MS,
              connectorId: "conn_gh_browser_1",
              connectorLabel: "GitHub (octo-dev)",
              accountHint: "@octo-dev",
            }));
            return;
          }
          res.end(JSON.stringify({
            id: "cqa_browser_gh_1",
            connectorKind: "github",
            mode: "device_flow",
            status: "pending",
            verificationUrl: "https://github.com/login/device",
            userCode: "WDJB-MJHT",
            instruction: "等待确认",
            statusText: "正在等待授权确认…",
            createdAt: Date.now() - 1_000,
            expiresAt: Date.now() + MOCK_ATTEMPT_TTL_MS,
          }));
          return;
        }
        if (req.method === "POST" && url === "/pocket/v1/assistant/connectors/discover") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            connectorKind: body.connectorKind ?? "rss",
            discoveredUrl: "https://blog.example.com/feeds/all.atom",
            title: "研发周刊",
            connected: true,
            connectorId: "conn_rss_browser_1",
            accountHint: "blog.example.com",
            message: "已自动识别并接入「研发周刊」",
          }));
          return;
        }
        if (req.method === "POST" && url === "/pocket/v1/assistant/connectors/quick-auth/start" && body.connectorKind === "webhook") {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({
            id: "cqa_browser_wh_1",
            connectorKind: "webhook",
            mode: "managed_webhook",
            status: "connected",
            instruction: "已生成托管 Webhook",
            statusText: "托管 Webhook 已一键生成并启用",
            createdAt: Date.now(),
            expiresAt: Date.now() + MOCK_ATTEMPT_TTL_MS,
            connectorId: "conn_webhook_browser_1",
            connectorLabel: "托管 Webhook 接收地址",
            accountHint: "已托管签名密钥 (••••cdef)",
            hookId: "whk_browser_1",
            webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/whk_browser_1",
            signingSecret: MOCK_WEBHOOK_SECRET,
            maskedSecretHint: "••••cdef",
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
    });
    const apiPort = await reserveLoopbackPort();
    await new Promise<void>((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
    t.after(() => { apiServer.closeAllConnections(); apiServer.close(); });

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-all-qa-"));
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

    await cdp.setViewport(WIDE_VIEWPORT_W, WIDE_VIEWPORT_H);
    await cdp.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    await cdp.evalJson(`window.__ALL_QA_HARNESS__.setApiBase(${JSON.stringify(`http://127.0.0.1:${apiPort}/pocket/`)})`);

    const combos: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
      { theme: "light", width: WIDE_VIEWPORT_W, height: WIDE_VIEWPORT_H },
      { theme: "dark", width: WIDE_VIEWPORT_W, height: WIDE_VIEWPORT_H },
      { theme: "light", width: NARROW_VIEWPORT_W, height: NARROW_VIEWPORT_H },
      { theme: "dark", width: NARROW_VIEWPORT_W, height: NARROW_VIEWPORT_H },
    ];

    for (const combo of combos) {
      ghPollCount = 0;
      allowGhConnect = false;
      await cdp.setViewport(combo.width, combo.height);
      await cdp.evalJson(`(() => { window.__ALL_QA_HARNESS__.setTheme(${JSON.stringify(combo.theme)}); window.__ALL_QA_HARNESS__.resetAll(); return true; })()`);
      await new Promise((r) => setTimeout(r, HARNESS_SETTLE_MS));

      const frame0 = await cdp.evalJson<{
        ghCode: string;
        ghManualFormCount: number;
        whManualFormCount: number;
        emailManualFormCount: number;
        calManualFormCount: number;
        emailPresetCount: number;
        hasNativeSelect: boolean;
        hasEmoji: boolean;
        hasDevJargon: boolean;
        overflowX: boolean;
        clipped: string[];
        occluded: string[];
      }>(`(() => {
        const gh = document.querySelector('[data-setup-id="csetup_qa_gh"]');
        const wh = document.querySelector('[data-setup-id="csetup_qa_wh"]');
        const email = document.querySelector('[data-setup-id="csetup_qa_email"]');
        const cal = document.querySelector('[data-setup-id="csetup_qa_cal"]');
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const clipped = [];
        const occluded = [];
        for (const el of Array.from(document.querySelectorAll('[data-testid="connector-setup-card"] button, [data-testid="connector-setup-card"] input'))) {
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
          ghCode: (gh.querySelector('[data-testid="connector-qa-device-code"]')?.textContent || '').trim(),
          ghManualFormCount: gh.querySelectorAll('[data-testid="connector-setup-manual-form"]').length,
          whManualFormCount: wh.querySelectorAll('[data-testid="connector-setup-manual-form"]').length,
          emailManualFormCount: email.querySelectorAll('[data-testid="connector-setup-manual-form"]').length,
          calManualFormCount: cal.querySelectorAll('[data-testid="connector-setup-manual-form"]').length,
          emailPresetCount: email.querySelectorAll('[data-testid^="connector-qa-preset-"]').length,
          hasNativeSelect: document.querySelectorAll('select').length > 0,
          hasEmoji: /\\p{Extended_Pictographic}/u.test(document.body.innerText),
          hasDevJargon: /\\b(?:CalDAV|ICS|AES-256)\\b/i.test(document.body.innerText),
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          clipped,
          occluded,
        };
      })()`);

      assert.equal(frame0.ghCode, "WDJB-MJHT");
      assert.equal(frame0.ghManualFormCount, 0);
      assert.equal(frame0.whManualFormCount, 0);
      assert.equal(frame0.emailManualFormCount, 0);
      assert.equal(frame0.calManualFormCount, 0);
      assert.ok(frame0.emailPresetCount >= 6);
      assert.equal(frame0.hasNativeSelect, false);
      assert.equal(frame0.hasEmoji, false);
      assert.equal(frame0.hasDevJargon, false, `${combo.theme}@${combo.width}: UI copy must avoid CalDAV/ICS/AES-256 dev jargon`);
      assert.equal(frame0.overflowX, false, `${combo.theme}@${combo.width}: horizontal overflow`);
      assert.deepEqual(frame0.clipped, [], `${combo.theme}@${combo.width}: clipped controls`);
      assert.deepEqual(frame0.occluded, [], `${combo.theme}@${combo.width}: occluded controls`);

      // Real interactive flow across all 5 cards!
      allowGhConnect = true;
      const result = await cdp.evalJson<{
        openedUrls: string[];
        ghStatus: string;
        ghBanner: string;
        rssStatus: string;
        rssBanner: string;
        whStatus: string;
        whUrlText: string;
        whHasOneTimeSecretRow: boolean;
        whCardJson: string;
        whUrlAfterRemount: string;
        whSecretRowAfterRemount: number;
        emailEndpointAfterPreset: string;
        emailManualCollapsedCount: number;
        calManualCountAfterPreset: number;
      }>(`(async () => {
        const gh = document.querySelector('[data-setup-id="csetup_qa_gh"]');
        const rss = document.querySelector('[data-setup-id="csetup_qa_rss"]');
        const wh = document.querySelector('[data-setup-id="csetup_qa_wh"]');
        const email = document.querySelector('[data-setup-id="csetup_qa_email"]');
        const cal = document.querySelector('[data-setup-id="csetup_qa_cal"]');

        gh.querySelector('[data-testid="connector-qa-primary-cta"]').click();

        const rssInput = rss.querySelector('[data-testid="connector-qa-discover-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(rssInput, 'https://blog.example.com');
        rssInput.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
        rss.querySelector('[data-testid="connector-qa-discover-submit"]').click();

        wh.querySelector('[data-testid="connector-qa-webhook-generate"]').click();

        email.querySelector('[data-testid="connector-qa-preset-qq_mail"]').click();
        await new Promise((r) => setTimeout(r, 30));
        email.querySelector('[data-testid="connector-qa-preset-open-auth"]').click();
        const emailEndpointAfterPreset = email.querySelector('[data-testid="connector-setup-field-endpoint"]')?.value || '';
        email.querySelector('[data-testid="connector-setup-toggle-manual"]').click();
        await new Promise((r) => setTimeout(r, 25));
        const emailManualCollapsedCount = email.querySelectorAll('[data-testid="connector-setup-manual-form"]').length;

        // Calendar preset shows official subscription portal WITHOUT expanding manual form
        cal.querySelector('[data-testid="connector-qa-preset-icloud_cal"]').click();
        await new Promise((r) => setTimeout(r, 25));
        cal.querySelector('[data-testid="connector-qa-preset-open-auth"]').click();
        const calManualCountAfterPreset = cal.querySelectorAll('[data-testid="connector-setup-manual-form"]').length;

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (
            gh.getAttribute('data-status') === 'connected' &&
            rss.getAttribute('data-status') === 'connected' &&
            wh.getAttribute('data-status') === 'connected'
          ) break;
          await new Promise((r) => setTimeout(r, 40));
        }

        const whHasOneTimeSecretRow = Boolean(wh.querySelector('[data-testid="connector-qa-webhook-secret"]'));
        const whUrlText = (wh.querySelector('[data-testid="connector-qa-webhook-result"]')?.textContent || '').trim();
        const whCardJson = JSON.stringify(window.__ALL_QA_HARNESS__.getWhCard());

        // Remount Webhook card -> persisted non-secret webhookUrl survives, one-time secret row does NOT!
        window.__ALL_QA_HARNESS__.remountWebhookCard();
        await new Promise((r) => setTimeout(r, 40));
        const whAfter = document.querySelector('[data-setup-id="csetup_qa_wh"]');
        const whUrlAfterRemount = (whAfter.querySelector('[data-testid="connector-qa-webhook-result"]')?.textContent || '').trim();
        const whSecretRowAfterRemount = whAfter.querySelectorAll('[data-testid="connector-qa-webhook-secret"]').length;

        return {
          openedUrls: window.__ALL_QA_HARNESS__.getOpenedUrls(),
          ghStatus: gh.getAttribute('data-status') || '',
          ghBanner: (gh.querySelector('[data-testid="connector-setup-connected-banner"]')?.textContent || '').trim(),
          rssStatus: rss.getAttribute('data-status') || '',
          rssBanner: (rss.querySelector('[data-testid="connector-setup-connected-banner"]')?.textContent || '').trim(),
          whStatus: whAfter.getAttribute('data-status') || '',
          whUrlText,
          whHasOneTimeSecretRow,
          whCardJson,
          whUrlAfterRemount,
          whSecretRowAfterRemount,
          emailEndpointAfterPreset,
          emailManualCollapsedCount,
          calManualCountAfterPreset,
        };
      })()`);

      assert.ok(result.openedUrls.includes("https://github.com/login/device"));
      assert.ok(result.openedUrls.includes("https://mail.qq.com/"));
      assert.ok(result.openedUrls.includes("https://www.icloud.com/calendar/"));
      assert.equal(result.ghStatus, "connected");
      assert.match(result.ghBanner, /读取 GitHub 仓库与 Issue/);
      assert.equal(result.ghBanner.includes("connector_github_api"), false);
      assert.equal(result.rssStatus, "connected");
      assert.match(result.rssBanner, /RSS 订阅拉取/);
      assert.equal(result.whStatus, "connected");
      assert.match(result.whUrlText, /\/v1\/assistant\/webhooks\/whk_browser_1/);
      assert.equal(result.whHasOneTimeSecretRow, true, "one-time signing secret copy row must appear on initial generation");
      assert.equal(result.whCardJson.includes("whsec_"), false, "persisted card payload must NEVER contain raw whsec_ secret");
      assert.match(result.whUrlAfterRemount, /\/v1\/assistant\/webhooks\/whk_browser_1/, "persisted non-secret webhookUrl must survive remount");
      assert.equal(result.whSecretRowAfterRemount, 0, "one-time signing secret must disappear after remount");
      assert.equal(result.emailEndpointAfterPreset, "https://imap.qq.com/");
      assert.equal(result.emailManualCollapsedCount, 0);
      assert.equal(result.calManualCountAfterPreset, 0, "Calendar preset click must NOT expand manual form");
    }

    // Regression (QA P1-2): status === "cancelled" stops GitHub Device Flow polling cleanly!
    ghCancelPollCount = 0;
    await cdp.evalJson(`window.__ALL_QA_HARNESS__.mountCancelledGithubCard()`);
    await new Promise((r) => setTimeout(r, HARNESS_POLL_MS * 3));
    const countAfterCancel = ghCancelPollCount;
    assert.ok(countAfterCancel >= 1, "cancelled attempt must poll once");
    await new Promise((r) => setTimeout(r, HARNESS_POLL_MS * 4));
    assert.equal(ghCancelPollCount, countAfterCancel, "poller must stop immediately upon status === cancelled");

    assert.deepEqual(cdp.pageErrors, [], `uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `console.error output: ${cdp.consoleErrors.join("; ")}`);
  });
});
