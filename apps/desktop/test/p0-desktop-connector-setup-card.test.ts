/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (Desktop Layer 3A):
 * - Mounts the REAL `<ConnectorSetupCard />` React component + real Desktop stylesheets
 *   (`tokens.css`, `app.css`, `connector-setup-card.css`) + `connectorReadyStore` in Headless Chrome
 * - Verifies across Light + Dark themes and Wide (1280x800) + Narrow (540x720) viewports:
 *   1. Password masking (`type="password"`) + reveal toggle (`password <-> text`) + zero plaintext secret in DOM after connect
 *   2. Submit failure (`校验失败`) preserves editable form for retry -> valid retry transitions to `已连接` banner
 *   3. Cross-device `connector_ready` (`configuredVia: "other_device"`) live-updates pending card immediately
 *   4. Zero viewport clipping, zero horizontal overflow, zero `elementFromPoint` occlusion on every interactive control
 *   5. Zero console/page errors, zero Emoji, zero `--mint-*` tokens in `connector-setup-card.css`, zero native `<select>`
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
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import { ToastProvider } from "./components/PocketUI";
import { ConnectorSetupCard } from "./components/ConnectorSetupCard";
import {
  publishConnectorReadyEvent,
  resetConnectorReadyClientState,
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
    resumeTask: "同步明天会议",
  });
}

function HarnessApp() {
  const [ghCard, setGhCard] = useState<ConnectorSetupCardPayload>(() => makeInitialGithubCard());
  const [calCard, setCalCard] = useState<ConnectorSetupCardPayload>(() => makeInitialCalendarCard());
  const [resetSeq, setResetSeq] = useState(0);
  const [submissions, setSubmissions] = useState<ConnectorSetupSubmitPayload[]>([]);

  const handleSubmit = async (payload: ConnectorSetupSubmitPayload): Promise<ConnectorSetupSubmitResult> => {
    setSubmissions((prev) => [...prev, payload]);
    if (payload.secrets.token === BAD_SECRET) {
      return {
        ok: false,
        setupId: payload.setupId,
        status: "failed",
        message: "GitHub 令牌鉴权失败，请检查后重试",
        card: sanitizeConnectorSetupCard({
          ...ghCard,
          status: "failed",
          statusMessage: "GitHub 令牌鉴权失败，请检查后重试",
        }),
      };
    }
    if (payload.secrets.token === GOOD_SECRET) {
      const readyAt = Date.now();
      return {
        ok: true,
        setupId: payload.setupId,
        status: "connected",
        message: "已连接，正在继续之前的任务",
        card: sanitizeConnectorSetupCard({
          ...ghCard,
          connectorId: "conn_gh_live_1",
          status: "connected",
          statusMessage: "已连接，正在继续之前的任务",
          connectedAt: readyAt,
          configuredVia: "inline_card",
          unlockedTools: ["connector.github_api"],
          accountHint: "github (••••2211)",
        }),
        readyEvent: {
          connectorId: "conn_gh_live_1",
          connectorKind: "github",
          setupIds: [payload.setupId],
          unlockedTools: ["connector.github_api"],
          configuredVia: "inline_card",
          readyAt,
          label: "GitHub",
          accountHint: "github (••••2211)",
        },
        resumed: true,
      };
    }
    return {
      ok: false,
      setupId: payload.setupId,
      status: "failed",
      message: "请填写有效的访问令牌",
    };
  };

  (window as unknown as Record<string, unknown>).__CSC_HARNESS__ = {
    GOOD_SECRET,
    BAD_SECRET,
    getSubmissions: () => submissions,
    setTheme: (theme: "light" | "dark") => {
      document.documentElement.setAttribute("data-theme", theme);
    },
    resetAll: () => {
      resetConnectorReadyClientState();
      setSubmissions([]);
      setGhCard(makeInitialGithubCard());
      setCalCard(makeInitialCalendarCard());
      setResetSeq((n) => n + 1);
    },
    emitCrossDeviceCalendarReady: () => {
      publishConnectorReadyEvent({
        connectorId: "conn_cal_remote_1",
        connectorKind: "calendar",
        setupIds: ["csetup_desktop_cal_2"],
        unlockedTools: ["connector.calendar_sync", "list_calendar_tasks"],
        configuredVia: "other_device",
        readyAt: Date.now(),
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

describe("P0 Desktop Real Browser: <ConnectorSetupCard /> (Light+Dark, Wide+Narrow, Masking, Retry, Cross-Device Sync, 0 Clipping/Occlusion)", () => {
  test("stylesheet has zero --mint-* tokens and component passes real Headless Chrome acceptance", async (t) => {
    const cssText = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/connector-setup-card.css"), "utf8");
    assert.equal(/--mint-/i.test(cssText), false, "connector-setup-card.css must use 0 --mint-* tokens");

    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const port = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();
    t.after(async () => { await vite.close(); });

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    t.after(async () => { await cdp.close(); });

    await cdp.setViewport(1280, 800);
    await cdp.navigate(`http://127.0.0.1:${port}${HARNESS_HTML_PATH}`);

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

      // 1. Check initial DOM: zero Emoji, zero native <select>, password masked + reveal toggle works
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
        const controls = Array.from(ghCard.querySelectorAll('button, input'));
        for (const el of controls) {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (rect.left < -0.5 || rect.right > vw + 0.5 || rect.top < -0.5 || rect.bottom > vh + 0.5) {
            clipped.push(el.getAttribute('data-testid') || el.tagName);
          }
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(cx, cy);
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
      assert.equal(initial.hasNativeSelect, false, `${combo.theme}@${combo.width}: must never render native <select>`);
      assert.equal(initial.hasEmoji, false, `${combo.theme}@${combo.width}: must contain 0 Emoji`);
      assert.equal(initial.initialInputType, "password");
      assert.equal(initial.revealedInputType, "text");
      assert.equal(initial.remaskedInputType, "password");
      assert.equal(initial.overflowX, false, `${combo.theme}@${combo.width}: horizontal overflow detected`);
      assert.deepEqual(initial.clippedControls, [], `${combo.theme}@${combo.width}: clipped controls`);
      assert.deepEqual(initial.occludedControls, [], `${combo.theme}@${combo.width}: occluded controls`);

      // 2. Real interaction: invalid submit -> failed error bar + editable retry -> valid submit -> connected + secret wiped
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

        // Fail first
        setInput(tokenInput, window.__CSC_HARNESS__.BAD_SECRET);
        await new Promise((r) => setTimeout(r, 20));
        submitBtn.click();
        await new Promise((r) => setTimeout(r, 50));
        const failedStatus = ghCard.getAttribute('data-status') || '';
        const errorEl = ghCard.querySelector('[data-testid="connector-setup-error"]');
        const errorText = errorEl ? errorEl.textContent.trim() : '';
        const retryLabel = submitBtn.textContent.trim();

        // Retry with valid secret
        setInput(tokenInput, window.__CSC_HARNESS__.GOOD_SECRET);
        await new Promise((r) => setTimeout(r, 20));
        submitBtn.click();
        await new Promise((r) => setTimeout(r, 50));
        const connectedStatus = ghCard.getAttribute('data-status') || '';
        const bannerEl = ghCard.querySelector('[data-testid="connector-setup-connected-banner"]');
        const connectedBanner = bannerEl ? bannerEl.textContent.trim() : '';
        const secretLeakedInDom =
          document.body.innerHTML.includes(window.__CSC_HARNESS__.GOOD_SECRET) ||
          document.body.innerHTML.includes(window.__CSC_HARNESS__.BAD_SECRET);

        // Cross-device connector_ready event updates second card live!
        window.__CSC_HARNESS__.emitCrossDeviceCalendarReady();
        await new Promise((r) => setTimeout(r, 40));
        const calCard = document.querySelector('[data-setup-id="csetup_desktop_cal_2"]');
        const calStatusAfterCrossDevice = calCard.getAttribute('data-status') || '';
        const calBannerEl = calCard.querySelector('[data-testid="connector-setup-connected-banner"]');
        const calBannerAfterCrossDevice = calBannerEl ? calBannerEl.textContent.trim() : '';

        return {
          failedStatus,
          errorText,
          retryLabel,
          connectedStatus,
          connectedBanner,
          secretLeakedInDom,
          calStatusAfterCrossDevice,
          calBannerAfterCrossDevice,
        };
      })()`);

      assert.equal(interaction.failedStatus, "failed");
      assert.match(interaction.errorText, /鉴权失败/);
      assert.match(interaction.retryLabel, /重新校验并连接/);
      assert.equal(interaction.connectedStatus, "connected");
      assert.match(interaction.connectedBanner, /已连接/);
      assert.equal(interaction.secretLeakedInDom, false, "plaintext secrets must NEVER survive in DOM");
      assert.equal(interaction.calStatusAfterCrossDevice, "connected");
      assert.match(interaction.calBannerAfterCrossDevice, /已通过其他设备连接/);
      assert.match(interaction.calBannerAfterCrossDevice, /connector\.calendar_sync/);
    }

    assert.deepEqual(cdp.pageErrors, [], `uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `console.error output: ${cdp.consoleErrors.join("; ")}`);
  });
});
