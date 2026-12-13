/**
 * Real Headless Chrome E2E verification for v0.3.26-beta.4 (Wave B):
 * 1. Converged Top-Right Spring Tool Dock (compact resting width + floating spring menu)
 * 2. Calendar Channel Task Board Tab (Calendar & Status views, inline add, upstream feed import)
 * 3. Top-Left Mode Switcher -> Pure Assistant Mode -> Dual Driver (Agent Driver) -> Collapsible Execution Chain -> /task capture -> Jump to Work Mode & Return Pill
 * 4. Expanded Built-in Agent & Harness Workflow Plugins in Settings
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DESKTOP_DIST = join(REPO_ROOT, "apps/desktop/dist");
const SCREENSHOT_DIR = process.env.POCKET_BETA4_SCREENSHOT_DIR || "";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function startStaticServer(rootDir: string): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolveStart, rejectStart) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0] || "/";
      const rel = reqPath === "/" ? "/index.html" : reqPath;
      const full = resolve(rootDir, `.${rel}`);
      if (!full.startsWith(rootDir) || !existsSync(full)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(full)] || "application/octet-stream" });
      res.end(readFileSync(full));
    });
    server.on("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectStart(new Error("failed to bind static server"));
        return;
      }
      resolveStart({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitForJson(url: string, timeoutMs = 15_000): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl);
  }

  async open(): Promise<void> {
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", () => rej(new Error("CDP WebSocket failed")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (!msg.id) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
      else entry.resolve(msg.result);
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall as (v: unknown) => void, reject: rejectCall });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalVal<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
    );
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value as T;
  }

  async waitFor(expression: string, label: string, timeoutMs = 12_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalVal<boolean>(`Boolean(${expression})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  async clickCenter(selector: string): Promise<void> {
    const pt = await this.evalVal<{ x: number; y: number } | null>(`(() => {
      const isVis = (n) => {
        const r = n.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        let cur = n;
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
          cur = cur.parentElement;
        }
        return true;
      };
      const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = all.find(isVis) || all[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, `Expected clickable rect for ${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  }

  async capturePng(name: string): Promise<void> {
    if (!SCREENSHOT_DIR) return;
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const shot = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(SCREENSHOT_DIR, `${name}.png`), Buffer.from(shot.data, "base64"));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const CHROME = findChrome();

describe("v0.3.26-beta.4 Wave B Real Chrome E2E: Spring Tool Dock, Calendar Task Board, Pure Assistant Mode & Dual Driver", () => {
  test(
    "verifies converged spring toolbox, Calendar Channel Task Board, Pure Assistant Mode + Dual Driver + Execution Chain, and workflow plugins",
    { skip: !CHROME || !existsSync(join(DESKTOP_DIST, "index.html")), timeout: 60_000 },
    async () => {
      const { server, url } = await startStaticServer(DESKTOP_DIST);
      const userDataDir = mkdtempSync(join(tmpdir(), "hp-beta4-chrome-"));
      let chromeProc: ChildProcess | null = null;
      let client: CdpClient | null = null;

      try {
        chromeProc = spawn(
          CHROME!,
          [
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--remote-debugging-port=0",
            `--user-data-dir=${userDataDir}`,
            "--window-size=1440,900",
            "about:blank",
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );

        const stderrBuf: string[] = [];
        const debugPort = await new Promise<number>((resPort, rejPort) => {
          const timer = setTimeout(() => rejPort(new Error(`Chrome DevTools URL timeout: ${stderrBuf.join("")}`)), 15_000);
          chromeProc!.stderr!.on("data", (chunk: Buffer) => {
            const s = chunk.toString("utf8");
            stderrBuf.push(s);
            const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(s);
            if (m) {
              clearTimeout(timer);
              resPort(Number(m[1]));
            }
          });
          chromeProc!.once("exit", (code) => {
            clearTimeout(timer);
            rejPort(new Error(`Chrome exited early (${code}): ${stderrBuf.join("")}`));
          });
        });

        const pages = (await waitForJson(`http://127.0.0.1:${debugPort}/json/list`)) as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
        assert.ok(page?.webSocketDebuggerUrl, "CDP page target must exist");

        client = new CdpClient(page.webSocketDebuggerUrl);
        await client.open();
        await client.send("Page.enable");
        await client.send("Runtime.enable");
        await client.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 900,
          deviceScaleFactor: 2,
          mobile: false,
        });

        await client.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            (() => {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeBeta4",
                lastServer: "demo://local"
              }));
              localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                theme: "light",
                onboarding: "done",
                tutorialStatus: 2,
                h5LayoutMode: "desktop"
              }));
            })();
          `,
        });

        await client.send("Page.navigate", { url });
        await client.waitFor(`Boolean(document.querySelector('[data-testid="topbar-toolbox-trigger"]'))`, "converged top-right toolbox trigger");

        // 0. Hover over bottom-left StatusQuotaStrip chip -> verify frosted floating hover card with window details & hidden alert explanation
        await client.waitFor(`Boolean(document.querySelector('[data-testid="status-quota-chip"]'))`, "bottom-left status quota chip");
        await new Promise((r) => setTimeout(r, 320));
        const quotaRect = await client.evalVal<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector('[data-testid="status-quota-chip"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(quotaRect, "bottom-left status quota chip must be visible");
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: quotaRect.x, y: quotaRect.y });
        await client.waitFor(`Boolean(document.querySelector('[data-testid="status-quota-hover-card"]'))`, "bottom-left frosted quota hover card");
        await new Promise((r) => setTimeout(r, 150));
        const hoverCardInfo = await client.evalVal<{ width: number; height: number; top: number; text: string } | null>(`(() => {
          const el = document.querySelector('[data-testid="status-quota-hover-card"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height, top: r.top, text: el.textContent || '' };
        })()`);
        assert.ok(hoverCardInfo && hoverCardInfo.width >= 200 && hoverCardInfo.height >= 60 && hoverCardInfo.top > 0, `quota hover card must be visibly rendered on screen (got ${JSON.stringify(hoverCardInfo)})`);
        await client.capturePng("beta4-light-quota-hover");
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 640, y: 360 });

        // 0b. Verify bottom-left telemetry consolidation (spend/fleet pills stay on LEFT half, right side stays calm)
        const leftTelemetryGeom = await client.evalVal<{ leftX: number; rightX: number; vw: number } | null>(`(() => {
          const el = document.querySelector('[data-testid="status-right-telemetry"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { leftX: r.left, rightX: r.right, vw: window.innerWidth };
        })()`);
        assert.ok(
          leftTelemetryGeom && leftTelemetryGeom.leftX < leftTelemetryGeom.vw * 0.55,
          `bottom telemetry must sit consolidated on the left half beside quota strip (got ${JSON.stringify(leftTelemetryGeom)})`,
        );

        // 0c. Verify ChatGPT-style Effort Slider + zero duplicate effort rows
        await client.evalVal(`(() => {
          const row = [...document.querySelectorAll('.v3-row')].find((el) => (el.textContent || '').includes('动态思考等级'));
          row?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 180));
        await client.evalVal(`(() => {
          const panes = [...document.querySelectorAll('.v3-pane')].filter((p) => {
            let cur = p;
            while (cur && cur !== document.body) {
              if (getComputedStyle(cur).visibility === 'hidden' || getComputedStyle(cur).display === 'none') return false;
              cur = cur.parentElement;
            }
            return p.getBoundingClientRect().width > 100;
          });
          const pane = panes.find((p) => (p.querySelector('.v3-pane-name')?.textContent || '').includes('动态思考等级')) || panes[0];
          if (pane && !pane.querySelector('.chat-scroll')) {
            pane.querySelector('button[aria-label="切换到对话视图"]')?.click();
          }
        })()`);
        await client.waitFor(`(() => {
          const btns = [...document.querySelectorAll('[data-testid="composer-model-combo"] .composer-effort-btn')];
          return btns.some((b) => {
            let cur = b;
            while (cur && cur !== document.body) {
              if (getComputedStyle(cur).visibility === 'hidden' || getComputedStyle(cur).display === 'none') return false;
              cur = cur.parentElement;
            }
            return b.getBoundingClientRect().width > 0;
          });
        })()`, "visible composer effort button");
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('[data-testid="composer-model-combo"] .composer-effort-btn')].find((b) => {
            let cur = b;
            while (cur && cur !== document.body) {
              if (getComputedStyle(cur).visibility === 'hidden' || getComputedStyle(cur).display === 'none') return false;
              cur = cur.parentElement;
            }
            return b.getBoundingClientRect().width > 0;
          });
          btn?.click();
        })()`);
        await client.waitFor(`Boolean(document.querySelector('[data-testid="effort-slider-track"]'))`, "ChatGPT-style effort slider track");
        await new Promise((r) => setTimeout(r, 180));
        await client.capturePng("beta4-light-effort-slider");
        // Verify clicking header switches cleanly to model list with ZERO duplicate effort rows (only 1 effort bar at bottom)
        await client.clickCenter('[data-testid="effort-slider-model-switch"]');
        await client.waitFor(`Boolean(document.querySelector('.model-pop-list'))`, "model list view");
        const effortBarCount = await client.evalVal<number>(`document.querySelectorAll('.model-effort-bar, [data-testid="model-pop-effort-bar"]').length`);
        assert.equal(effortBarCount, 1, "model picker must render at most 1 effort control (zero duplicate rows)");
        await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });

        // 0d. Verify Spend Heat-Grid hover card anchors directly over the hovered micro-square (never 400px away!)
        await client.clickCenter('[data-testid="status-quota-chip"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, "quota overview popover");
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('[data-testid="quota-overview-popover"] button')].find((b) => (b.textContent || '').includes('花费'));
          btn?.click();
        })()`);
        await client.waitFor(`Boolean(document.querySelector('.spend-heat-cell'))`, "spend heat cells");
        const targetCellRect = await client.evalVal<{ x: number; y: number } | null>(`(() => {
          const cells = [...document.querySelectorAll('.spend-heat-cell')];
          const target = cells[Math.min(2, cells.length - 1)];
          if (!target) return null;
          const r = target.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(targetCellRect, "spend heat cell rect must exist");
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: targetCellRect.x, y: targetCellRect.y });
        await client.waitFor(`Boolean(document.querySelector('[data-testid="spend-hover-card"]'))`, "spend hover card");
        await new Promise((r) => setTimeout(r, 120));
        const cellHoverDist = await client.evalVal<{ dx: number; cellX: number; cardX: number } | null>(`(() => {
          const cells = [...document.querySelectorAll('.spend-heat-cell')];
          const target = cells[Math.min(2, cells.length - 1)];
          const card = document.querySelector('[data-testid="spend-hover-card"]');
          if (!target || !card) return null;
          const cr = target.getBoundingClientRect();
          const hr = card.getBoundingClientRect();
          const cellX = cr.left + cr.width / 2;
          const cardX = hr.left + hr.width / 2;
          return { dx: Math.abs(cardX - cellX), cellX, cardX };
        })()`);
        assert.ok(
          cellHoverDist && cellHoverDist.dx <= 130,
          `spend heat hover card must anchor right above hovered square (got ${JSON.stringify(cellHoverDist)})`,
        );
        await client.capturePng("beta4-light-spend-anchor");
        await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });

        // 1. Verify Top-Right Converged Tool Dock compact footprint & smooth spring menu
        const triggerWidth = await client.evalVal<number>(
          `document.querySelector('[data-testid="topbar-toolbox-trigger"]').getBoundingClientRect().width`,
        );
        assert.ok(triggerWidth > 50 && triggerWidth < 140, `converged toolbox trigger must stay compact (got ${triggerWidth}px)`);

        await client.clickCenter('[data-testid="topbar-toolbox-trigger"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="topbar-toolbox-menu"]'))`, "floating spring toolbox menu");
        await new Promise((r) => setTimeout(r, 260));
        await client.capturePng("beta4-light-toolbox-open");

        // 2. Open Calendar Channel Task Board Tab from the Tool Dock
        await client.clickCenter('[data-testid="toolbox-item-tasks"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="task-board-view"]'))`, "Calendar Task Board tab");
        await client.waitFor(`document.querySelectorAll('[data-testid="task-board-card"]').length >= 4`, "seeded demo tasks");
        // Dismiss floating demo PiP card so full Task Board columns are unobstructed
        await client.evalVal(`(() => {
          const closeBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '关闭浮窗');
          closeBtn?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 180));
        await client.capturePng("beta4-light-task-board");

        // Toggle Status Lane view and back to Calendar view
        await client.clickCenter('[data-testid="task-board-view-status"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="task-col-doing"]'))`, "status lane columns");
        await client.clickCenter('[data-testid="task-board-view-calendar"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="task-col-backlog"]'))`, "calendar columns restored");

        // Open Upstream Subscriptions modal and import an upstream issue
        await client.clickCenter('[data-testid="task-board-feeds-btn"]');
        await client.waitFor(`Boolean(document.querySelector('.tb-feed-card'))`, "upstream feed card");
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('.tb-feed-item button')].find((b) => (b.textContent || '').includes('纳入今日'));
          btn?.click();
        })()`);
        await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });

        // Dark mode screenshot of Calendar Task Board
        await client.evalVal(`document.documentElement.dataset.theme = 'dark'`);
        await new Promise((r) => setTimeout(r, 150));
        await client.capturePng("beta4-dark-task-board");
        await client.evalVal(`document.documentElement.dataset.theme = 'light'`);

        // 3. Switch to Pure Assistant Mode via Top-Left Mode Switcher
        await client.clickCenter('[data-testid="mode-switch-assistant"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="pure-assistant-stage"]'))`, "Pure Assistant Mode stage");
        await client.waitFor(`Boolean(document.querySelector('[data-testid="assistant-driver-switcher"]'))`, "Xiaoyang dual-driver switcher");

        // Switch Xiaoyang to Agent Driver & dispatch a message + verify collapsible Execution Chain
        await client.clickCenter('[data-testid="assistant-driver-agent"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="assistant-agent-bind-bar"]'))`, "Agent Driver bind bar");

        await client.evalVal(`(() => {
          const ta = document.querySelector('.v3-assistant-stage textarea');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, '帮我看一下大家现在的进展');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await client.clickCenter('.v3-assistant-stage button[aria-label="发送"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="assistant-exec-chain"]'))`, "ChatUI-parity collapsible execution chain");
        await client.clickCenter('[data-testid="assistant-exec-chain"] .asst-exec-head');
        await client.waitFor(`Boolean(document.querySelector('.asst-exec-steps'))`, "expanded execution chain steps");

        // Verify /task quick command directly inside Xiaoyang chat adds a task to Today's rail
        const beforeRailTasks = await client.evalVal<number>(`document.querySelectorAll('.v3-asst-task-row').length`);
        await client.evalVal(`(() => {
          const ta = document.querySelector('.v3-assistant-stage textarea');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, '/task 验收全量双驱动与看板联动');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await client.clickCenter('.v3-assistant-stage button[aria-label="发送"]');
        await client.waitFor(
          `document.querySelectorAll('.v3-asst-task-row').length > ${beforeRailTasks} || (document.querySelector('.v3-asst-rail')?.textContent || '').includes('验收全量双驱动')`,
          "task created from Xiaoyang /task command appears in Today rail",
        );

        await new Promise((r) => setTimeout(r, 180));
        await client.capturePng("beta4-light-assistant-mode");
        await client.evalVal(`document.documentElement.dataset.theme = 'dark'`);
        await new Promise((r) => setTimeout(r, 150));
        await client.capturePng("beta4-dark-assistant-mode");
        await client.evalVal(`document.documentElement.dataset.theme = 'light'`);

        // Jump from Pure Assistant Mode Pulse Rail straight into an Agent in Work Mode -> verify Return Pill -> glide back!
        await client.clickCenter('.v3-asst-agent-row');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="return-assistant-mode-pill"]'))`, "Return to Assistant pill in Work Mode");
        await client.clickCenter('[data-testid="return-assistant-mode-pill"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="pure-assistant-stage"]'))`, "Returned cleanly to Pure Assistant Mode");

        // Return to Work Mode and verify the 4 new Agent & Harness Workflow Plugins render in Settings -> 扩展市场
        await client.clickCenter('[data-testid="mode-switch-work"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="topbar-toolbox-trigger"]'))`, "returned to Work Mode");
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '设置');
          btn?.click();
        })()`);
        await client.waitFor(`Boolean(document.querySelector('.sf-nav'))`, "Settings modal");
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('.sf-nav button')].find((b) => (b.textContent || '').includes('扩展市场'));
          btn?.click();
        })()`);
        await client.waitFor(`document.querySelectorAll('[data-testid="agent-workflow-plugins"] [role="switch"]').length === 4`, "4 new Agent & Harness workflow plugins");

        // Also verify Experimental pane updated previews (list-native Swarm tree + Codex + Claude + OMP) & capture PNG
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('.sf-nav button')].find((b) => (b.textContent || '').includes('实验性功能'));
          btn?.click();
        })()`);
        await client.waitFor(`Boolean(document.querySelector('[data-testid="exp-swarm-tree-preview"]'))`, "updated list-native swarm tree preview in Experimental");
        await client.waitFor(`Boolean(document.querySelector('[data-testid="exp-codex-preview"]'))`, "Codex adapter preview in Experimental");
        await client.waitFor(`Boolean(document.querySelector('[data-testid="exp-claude-preview"]'))`, "Claude Code adapter preview in Experimental");
        await new Promise((r) => setTimeout(r, 150));
        await client.capturePng("beta4-light-experimental");

        // Verify Appearance pane promotes 微缩分屏图 as 方案 A（默认）
        await client.evalVal(`(() => {
          const btn = [...document.querySelectorAll('.sf-nav button')].find((b) => (b.textContent || '').includes('外观'));
          btn?.click();
        })()`);
        await client.waitFor(`(document.querySelector('.sf-scheme-card.active')?.textContent || '').includes('微缩分屏图')`, "default sidebar layout scheme is 微缩分屏图 (方案 A 默认)");
      } finally {
        client?.close();
        chromeProc?.kill("SIGKILL");
        server.close();
        try {
          rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // ignore macOS profile lock
        }
      }
    },
  );
});
