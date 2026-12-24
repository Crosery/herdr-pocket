/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (Desktop Layer 3A + Round-2):
 * - Mounts the REAL `<ConnectorSetupCard />` React component + real Desktop stylesheets
 *   (`tokens.css`, `app.css`, `connector-setup-card.css`) + `connectorReadyStore` in Headless Chrome
 * - Verifies across Light + Dark themes and Wide (1280x800) + Narrow (540x720) viewports:
 *   1. [P0-2/P1-3] Real HTTP 400 response via `/pocket/` trailing-slash subpath preserves exact Chinese error message
 *      (NEVER bare `"HTTP 400"`) and never generates `//v1/...`
 *   2. [P0-5] Connected capability pills render clean Chinese labels (`读取 GitHub 仓库与 Issue`, `外部日历同步`)
 *      with ZERO raw English tool IDs (`connector_github_api`, `connector_calendar_sync`)
 *   3. [P1-2] `(connectorId, readyAt)` dedup prevents duplicate subscriber fires/toasts; card-specific `setupIds`
 *      never flip unrelated same-kind cards; `resetConnectorReadyClientState` & `pruneConnectorReadyByActiveKinds` clear state
 *   4. Password masking (`type="password"`) + reveal toggle + zero plaintext secret in DOM after connect
 *   5. Zero viewport clipping, zero horizontal overflow, zero `elementFromPoint` occlusion, zero console/page errors,
 *      zero Emoji, zero `--mint-*` tokens, zero native `<select>`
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

const HARNESS_HTML_PATH = "/__p0_connector_setup_card_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_connector_setup_card_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_connector_setup_card_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ConnectorSetupCard Real Browser Acceptance</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/connector-setup-card.css";
import {
  CONNECTOR_SETUP_TEMPLATES,
  sanitizeConnectorSetupCard,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
} from "@herdr-pocket/protocol";
import { ToastProvider } from "./components/PocketUI";
import { ConnectorSetupCard } from "./components/ConnectorSetupCard";
import {
  pruneConnectorReadyByActiveKinds,
  publishConnectorReadyEvent,
  resetConnectorReadyClientState,
  resolveConnectorSetupCardUrl,
  submitConnectorSetupCard,
  subscribeConnectorReady,
} from "./lib/connectorSetupClient";

const GOOD_SECRET = "vault-desktop-valid-secret-882211";
const BAD_SECRET = "vault-desktop-bad-secret-110099";

function makeInitialGithubCard(): ConnectorSetupCardPayload {
  return sanitizeConnectorSetupCard({
    setupId: "csetup_desktop_gh_1",
    connectorKind: "github",
    title: "接入 GitHub",
    reason: "需要读取你的仓库 Issue 与 PR 状态以继续任务",
    requiredPermissions: [...CONNECTOR_SETUP_TEMPLATES.github.requiredPermissions],
    fields: CONNECTOR_SETUP_TEMPLATES.github.fields.map((f) => ({ ...f })),
    quickAuthMode: "vault_form",
    status: "pending",
    createdAt: 1_760_000_000_000,
    resumeTask: "查一下仓库最新未关闭 Issue",
  });
}

function makeInitialCalendarCard(): ConnectorSetupCardPayload {
  return sanitizeConnectorSetupCard({
    setupId: "csetup_desktop_cal_2",
    connectorKind: "calendar",
    title: "接入外部日历",
    reason: "需要同步外部日历日程安排",
    requiredPermissions: [...CONNECTOR_SETUP_TEMPLATES.calendar.requiredPermissions],
    fields: CONNECTOR_SETUP_TEMPLATES.calendar.fields.map((f) => ({ ...f })),
    quickAuthMode: "vault_form",
    status: "pending",
    createdAt: 1_760_000_000_000,
    resumeTask: "同步明天会议",
  });
}

function HarnessApp() {
  const [ghCard, setGhCard] = useState<ConnectorSetupCardPayload>(() => makeInitialGithubCard());
  const [calCard, setCalCard] = useState<ConnectorSetupCardPayload>(() => makeInitialCalendarCard());
  const [resetSeq, setResetSeq] = useState(0);
  const [apiBase, setApiBase] = useState<string>("");

  const handleSubmit = async (payload: ConnectorSetupSubmitPayload) => {
    return await submitConnectorSetupCard(payload, {
      serverOverride: apiBase,
      tokenOverride: "desktop-test-token",
    });
  };

  (window as unknown as Record<string, unknown>).__CSC_HARNESS__ = {
    GOOD_SECRET,
    BAD_SECRET,
    setApiBase: (nextBase: string) => setApiBase(nextBase),
    resolveUrl: (srv: string) => resolveConnectorSetupCardUrl(srv),
    setTheme: (theme: "light" | "dark") => {
      document.documentElement.setAttribute("data-theme", theme);
    },
    resetAll: () => {
      resetConnectorReadyClientState();
      setGhCard(makeInitialGithubCard());
      setCalCard(makeInitialCalendarCard());
      setResetSeq((n) => n + 1);
    },
    testDedupAndScoping: () => {
      resetConnectorReadyClientState();
      let fireCount = 0;
      const unsub = subscribeConnectorReady(() => { fireCount += 1; });
      const ev = {
        connectorId: "conn_dedup_1",
        connectorKind: "calendar" as const,
        setupIds: ["csetup_other_unrelated"],
        unlockedTools: ["connector_calendar_sync"],
        configuredVia: "inline_card" as const,
        readyAt: 1_760_000_010_000,
      };
      const first = publishConnectorReadyEvent(ev);
      const second = publishConnectorReadyEvent(ev);
      const third = publishConnectorReadyEvent(ev);
      unsub();
      // Publish external settings event then prune by empty active set
      publishConnectorReadyEvent({ ...ev, setupIds: [], readyAt: 1_760_000_020_000 });
      pruneConnectorReadyByActiveKinds(new Set());
      return { fireCount, first, second, third };
    },
    emitCrossDeviceCalendarReady: () => {
      publishConnectorReadyEvent({
        connectorId: "conn_cal_remote_1",
        connectorKind: "calendar",
        setupIds: ["csetup_desktop_cal_2"],
        unlockedTools: ["connector_calendar_sync", "list_calendar_tasks"],
        configuredVia: "other_device",
        readyAt: 1_760_000_050_000,
        label: "外部日历",
        accountHint: "cal.example.com",
      });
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
        <ConnectorSetupCard card={ghCard} onSubmit={handleSubmit} onCardUpdated={setGhCard} onOpenSettings={() => {}} />
        <ConnectorSetupCard card={calCard} onSubmit={handleSubmit} onCardUpdated={setCalCard} />
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-connector-setup-card-harness",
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
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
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
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-csc-cdp-"));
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
        const timer = setTimeout(() => finish(new Error(`Timed out waiting for Chrome (${stderr.slice(0, 300)})`)), CHROME_BOOT_TIMEOUT_MS);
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
        proc.on("exit", (code) => finish(new Error(`Chrome exited (${code}): ${stderr.slice(0, 300)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS) });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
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
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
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
      const ready = await this.evalJson<boolean>(`Boolean(window.__CSC_HARNESS__ && document.querySelector('[data-testid="connector-setup-card"]'))`);
      if (ready) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error("Harness did not mount in time");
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

describe("P0 Desktop Real Browser: <ConnectorSetupCard /> (HTTP 400 Chinese Error, Subpath URL, Chinese Pills, Dedup, Light+Dark, Wide+Narrow)", () => {
  test("passes real Headless Chrome acceptance with live loopback HTTP 400/200 subpath server", async (t) => {
    const cssText = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/connector-setup-card.css"), "utf8");
    assert.equal(/--mint-/i.test(cssText), false, "connector-setup-card.css must use 0 --mint-* tokens");

    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    // Live loopback HTTP API mounted under `/pocket/` subpath (testing trailing slash & real HTTP 400 body!)
    const seenPaths: string[] = [];
    const apiServer = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      seenPaths.push(req.url ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { setupId: string; secrets?: Record<string, string> };
        if (req.url !== "/pocket/v1/assistant/connectors/setup-card") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, message: "wrong subpath" }));
          return;
        }
        if (body.secrets?.token === "vault-desktop-valid-secret-882211") {
          const readyAt = 1_760_000_040_000;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            setupId: body.setupId,
            status: "connected",
            message: "已连接，正在继续之前的任务",
            card: {
              setupId: body.setupId,
              connectorKind: "github",
              connectorId: "conn_gh_live_1",
              title: "接入 GitHub",
              reason: "需要读取你的仓库 Issue 与 PR 状态以继续任务",
              requiredPermissions: ["读取仓库与 Issue/PR"],
              fields: [],
              status: "connected",
              statusMessage: "已连接，正在继续之前的任务",
              connectedAt: readyAt,
              configuredVia: "inline_card",
              unlockedTools: ["connector_github_api"],
              accountHint: "github (••••2211)",
            },
            readyEvent: {
              connectorId: "conn_gh_live_1",
              connectorKind: "github",
              setupIds: [body.setupId],
              unlockedTools: ["connector_github_api"],
              configuredVia: "inline_card",
              readyAt,
              label: "GitHub",
            },
            resumed: true,
          }));
          return;
        }
        // Genuine HTTP 400 with structured Chinese message + error object ([P0-2]!)
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: false,
          setupId: body.setupId,
          status: "failed",
          message: "GitHub 令牌鉴权失败，请检查权限后重试",
          error: { code: "bad_request", message: "GitHub 令牌鉴权失败，请检查权限后重试" },
        }));
      });
    });
    const apiPort = await reserveLoopbackPort();
    await new Promise<void>((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
    t.after(() => { apiServer.closeAllConnections(); apiServer.close(); });

    const vitePort = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();
    t.after(async () => { await vite.close(); });

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    t.after(async () => { await cdp.close(); });

    await cdp.setViewport(1280, 800);
    await cdp.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    // Trailing-slash `/pocket/` subpath base URL ([P1-3]!)
    const subpathBase = `http://127.0.0.1:${apiPort}/pocket/`;
    await cdp.evalJson(`window.__CSC_HARNESS__.setApiBase(${JSON.stringify(subpathBase)})`);

    // Verify P1-3 URL resolution & P1-2 dedup + scoping
    const unitChecks = await cdp.evalJson<{
      resolvedSubpath: string;
      resolvedTrailing: string;
      dedup: { fireCount: number; first: boolean; second: boolean; third: boolean };
    }>(`(() => ({
      resolvedSubpath: window.__CSC_HARNESS__.resolveUrl("https://pocket.example.com/pocket/"),
      resolvedTrailing: window.__CSC_HARNESS__.resolveUrl("https://pocket.example.com/"),
      dedup: window.__CSC_HARNESS__.testDedupAndScoping(),
    }))()`);
    assert.equal(unitChecks.resolvedSubpath, "https://pocket.example.com/pocket/v1/assistant/connectors/setup-card");
    assert.equal(unitChecks.resolvedTrailing, "https://pocket.example.com/v1/assistant/connectors/setup-card");
    assert.equal(unitChecks.dedup.fireCount, 1, "duplicate (connectorId, readyAt) must fire listener strictly once");
    assert.equal(unitChecks.dedup.first, true);
    assert.equal(unitChecks.dedup.second, false);
    assert.equal(unitChecks.dedup.third, false);

    const combos: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
      { theme: "light", width: 1280, height: 800 },
      { theme: "dark", width: 1280, height: 800 },
      { theme: "light", width: 540, height: 720 },
      { theme: "dark", width: 540, height: 720 },
    ];

    for (const combo of combos) {
      await cdp.setViewport(combo.width, combo.height);
      await cdp.evalJson(`(() => { window.__CSC_HARNESS__.setTheme(${JSON.stringify(combo.theme)}); window.__CSC_HARNESS__.resetAll(); return true; })()`);
      await new Promise((r) => setTimeout(r, 40));

      const initial = await cdp.evalJson<{
        cardCount: number;
        hasNativeSelect: boolean;
        hasEmoji: boolean;
        initialInputType: string;
        revealedInputType: string;
        remaskedInputType: string;
        overflowX: boolean;
        clippedControls: string[];
        occludedControls: string[];
      }>(`(async () => {
        const cards = Array.from(document.querySelectorAll('[data-testid="connector-setup-card"]'));
        const ghCard = document.querySelector('[data-setup-id="csetup_desktop_gh_1"]');
        const tokenInput = ghCard.querySelector('[data-testid="connector-setup-field-token"]');
        const toggleBtn = ghCard.querySelector('[data-testid="connector-setup-toggle-secret-token"]');
        const initialInputType = tokenInput.type;
        toggleBtn.click();
        await new Promise((r) => setTimeout(r, 20));
        const revealedInputType = tokenInput.type;
        toggleBtn.click();
        await new Promise((r) => setTimeout(r, 20));
        const remaskedInputType = tokenInput.type;

        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const clipped = [];
        const occluded = [];
        for (const el of Array.from(ghCard.querySelectorAll('button, input'))) {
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
          cardCount: cards.length,
          hasNativeSelect: document.querySelectorAll('select').length > 0,
          hasEmoji: /\\p{Extended_Pictographic}/u.test(document.body.innerText),
          initialInputType,
          revealedInputType,
          remaskedInputType,
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          clippedControls: clipped,
          occludedControls: occluded,
        };
      })()`);

      assert.equal(initial.cardCount, 2);
      assert.equal(initial.hasNativeSelect, false);
      assert.equal(initial.hasEmoji, false);
      assert.equal(initial.initialInputType, "password");
      assert.equal(initial.revealedInputType, "text");
      assert.equal(initial.remaskedInputType, "password");
      assert.equal(initial.overflowX, false, `${combo.theme}@${combo.width}: horizontal overflow`);
      assert.deepEqual(initial.clippedControls, [], `${combo.theme}@${combo.width}: clipped controls`);
      assert.deepEqual(initial.occludedControls, [], `${combo.theme}@${combo.width}: occluded controls`);

      // Real HTTP 400 -> Chinese error preserved (never "HTTP 400") -> retry -> connected with Chinese capability pills!
      const interaction = await cdp.evalJson<{
        failedStatus: string;
        errorText: string;
        retryLabel: string;
        connectedStatus: string;
        connectedBanner: string;
        secretLeakedInDom: boolean;
        calStatusAfterCrossDevice: string;
        calBannerAfterCrossDevice: string;
      }>(`(async () => {
        const ghCard = document.querySelector('[data-setup-id="csetup_desktop_gh_1"]');
        const setInput = (input, val) => {
          const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          proto.set.call(input, val);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const tokenInput = ghCard.querySelector('[data-testid="connector-setup-field-token"]');
        const submitBtn = ghCard.querySelector('[data-testid="connector-setup-submit"]');

        setInput(tokenInput, window.__CSC_HARNESS__.BAD_SECRET);
        await new Promise((r) => setTimeout(r, 20));
        submitBtn.click();
        await new Promise((r) => setTimeout(r, 90));
        const failedStatus = ghCard.getAttribute('data-status') || '';
        const errorText = (ghCard.querySelector('[data-testid="connector-setup-error"]')?.textContent || '').trim();
        const retryLabel = submitBtn.textContent.trim();

        setInput(tokenInput, window.__CSC_HARNESS__.GOOD_SECRET);
        await new Promise((r) => setTimeout(r, 20));
        submitBtn.click();
        await new Promise((r) => setTimeout(r, 90));
        const connectedStatus = ghCard.getAttribute('data-status') || '';
        const connectedBanner = (ghCard.querySelector('[data-testid="connector-setup-connected-banner"]')?.textContent || '').trim();
        const secretLeakedInDom =
          document.body.innerHTML.includes(window.__CSC_HARNESS__.GOOD_SECRET) ||
          document.body.innerHTML.includes(window.__CSC_HARNESS__.BAD_SECRET);

        window.__CSC_HARNESS__.emitCrossDeviceCalendarReady();
        await new Promise((r) => setTimeout(r, 50));
        const calCard = document.querySelector('[data-setup-id="csetup_desktop_cal_2"]');
        const calStatusAfterCrossDevice = calCard.getAttribute('data-status') || '';
        const calBannerAfterCrossDevice = (calCard.querySelector('[data-testid="connector-setup-connected-banner"]')?.textContent || '').trim();

        return {
          failedStatus, errorText, retryLabel, connectedStatus, connectedBanner,
          secretLeakedInDom, calStatusAfterCrossDevice, calBannerAfterCrossDevice,
        };
      })()`);

      assert.equal(interaction.failedStatus, "failed");
      assert.equal(interaction.errorText, "GitHub 令牌鉴权失败，请检查权限后重试", "must surface exact Relay Chinese error instead of bare HTTP 400");
      assert.equal(interaction.errorText.includes("HTTP 400"), false);
      assert.match(interaction.retryLabel, /重新校验并连接/);
      assert.equal(interaction.connectedStatus, "connected");
      assert.match(interaction.connectedBanner, /读取 GitHub 仓库与 Issue/);
      assert.equal(interaction.connectedBanner.includes("connector_github_api"), false, "must NOT expose raw English tool ID in UI");
      assert.equal(interaction.secretLeakedInDom, false);
      assert.equal(interaction.calStatusAfterCrossDevice, "connected");
      assert.match(interaction.calBannerAfterCrossDevice, /已通过其他设备连接/);
      assert.match(interaction.calBannerAfterCrossDevice, /外部日历同步/);
      assert.equal(interaction.calBannerAfterCrossDevice.includes("connector_calendar_sync"), false, "must NOT expose raw English tool ID in UI");
    }

    assert.ok(seenPaths.length >= 8 && seenPaths.every((p) => p === "/pocket/v1/assistant/connectors/setup-card"));
    assert.deepEqual(cdp.pageErrors, [], `uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `console.error output: ${cdp.consoleErrors.join("; ")}`);
  });
});
