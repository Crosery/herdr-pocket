/**
 * Real Headless Chrome E2E verification for v0.3.26-beta.3:
 * 1. HRP PeerMessageRow expand/collapse focus stability (pinned-bottom + live streaming growth)
 * 2. List-native Antigravity Swarm Tree in Sidebar + Sleek Inspector Roster (ZERO yellow top-of-chat bar)
 * 3. Spend Heat-Grid jewel micro-squares + floating hover cards + brand/project icons
 * 4. Bottom-right precision telemetry hover cards + Unified Model/Effort combo + Auto-Resume toggle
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
const SCREENSHOT_DIR = process.env.POCKET_BETA3_SCREENSHOT_DIR || "";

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
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const desc = (res.exceptionDetails as { text?: string; exception?: { description?: string } }).exception?.description;
      throw new Error(`Eval exception: ${desc || res.exceptionDetails.text}`);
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
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0 || cs.pointerEvents === 'none') {
            if (cur === n || !cur.classList.contains('v3-agent-body')) return false;
          }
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

  async hoverCenter(selector: string): Promise<void> {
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
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, `Expected hoverable rect for ${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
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

describe("v0.3.26-beta.3 Real Chrome E2E: HRP expand focus stability, Swarm list tree, Spend & Telemetry", () => {
  test(
    "verifies HRP card expand focus-anchor (0px drift under streaming), list-native Swarm tree, Spend micro-grid & hover cards, Bottom-right telemetry, and unified composer",
    { skip: !CHROME || !existsSync(join(DESKTOP_DIST, "index.html")), timeout: 60_000 },
    async () => {
      const { server, url } = await startStaticServer(DESKTOP_DIST);
      const userDataDir = mkdtempSync(join(tmpdir(), "hp-beta3-chrome-"));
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

        // Pre-seed mock demo session directly so app boots straight into Workbench
        await client.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            (() => {
              if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
                localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                  server: "demo://local",
                  token: "demo-token",
                  deviceId: "dev-viewer",
                  deviceName: "ChromeBeta3",
                  lastServer: "demo://local"
                }));
              }
              if (!localStorage.getItem("herdr-pocket-client-prefs-v1")) {
                localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                  theme: "light",
                  onboarding: "done",
                  tutorialStatus: 2,
                  h5LayoutMode: "desktop"
                }));
              }
            })();
          `,
        });

        await client.send("Page.navigate", { url });
        await client.waitFor(`document.querySelectorAll('.v3-agent').length >= 4`, "sidebar mock agents hydrated");

        // 1. Click Antigravity Swarm agent t6 in Sidebar and switch pane to Chat view
        const t6Clicked = await client.evalVal<boolean>(`(() => {
          const row = [...document.querySelectorAll('.v3-agent')].find((el) => (el.textContent || '').includes('动态思考等级'));
          if (!row) return false;
          row.click();
          return true;
        })()`);
        assert.equal(t6Clicked, true, "must find and focus Antigravity t6 agent");

        // Helper injected in page for truly visible active focused pane (ignoring hidden background tabs)
        await client.evalVal(`(() => {
          window.__pageErrors = [];
          window.addEventListener('error', (e) => window.__pageErrors.push(String(e.message || e.error)));
          window.addEventListener('unhandledrejection', (e) => window.__pageErrors.push(String(e.reason)));
          window.__activePane = () => {
            const panes = [...document.querySelectorAll('.v3-pane.is-focused')];
            const visible = panes.filter((p) => {
              const r = p.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              let cur = p;
              while (cur && cur.nodeType === 1) {
                const cs = getComputedStyle(cur);
                if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
                cur = cur.parentElement;
              }
              return true;
            });
            return visible.find((p) => (p.querySelector('.v3-pane-name')?.textContent || '').includes('动态思考等级'))
              || visible[0]
              || panes[0]
              || null;
          };
        })()`);

        await client.waitFor(
          `(window.__activePane()?.querySelector('.v3-pane-name')?.textContent || '').includes('动态思考等级')`,
          "focused pane switched to Antigravity t6",
        );
        await client.evalVal(`(() => {
          const pane = window.__activePane();
          if (pane?.querySelector('.chat-scroll')) return 'already-chat';
          pane?.querySelector('button[aria-label="切换到对话视图"]')?.click();
          return 'clicked-chat';
        })()`);
        await client.waitFor(
          `Boolean(window.__activePane()?.querySelector('.chat-scroll .peer-row'))`,
          "focused pane renders HRP PeerMessageRow",
        );

        // 2. Verify NO ugly yellow top-of-chat Swarm bar exists!
        const hasYellowTopBar = await client.evalVal<boolean>(
          `Boolean(window.__activePane()?.querySelector('[data-testid="chat-swarm-hive-bar"]'))`,
        );
        assert.equal(hasYellowTopBar, false, "ugly yellow top-of-chat Swarm bar must NOT exist");

        // 3. Verify List-Native Sidebar Swarm Tree expands cleanly underneath coordinator
        await client.waitFor(`Boolean(document.querySelector('[data-testid="sidebar-swarm-toggle"]'))`, "sidebar swarm toggle");
        await client.clickCenter('[data-testid="sidebar-swarm-toggle"]');
        await client.waitFor(
          `document.querySelectorAll('[data-testid="sidebar-swarm-worker"]').length >= 3`,
          "sidebar inline Swarm worker rows",
        );

        // 4. Verify Unified Orca/T3Code Model + Effort Combo Pill + Dynamic Auto-Resume Toggle
        await client.waitFor(
          `Boolean(window.__activePane()?.querySelector('[data-testid="composer-model-combo"]'))`,
          "unified model+effort combo pill",
        );
        const composerAudit = await client.evalVal<{
          hasCombo: boolean;
          hasModelBtn: boolean;
          hasEffortBtn: boolean;
          hasAutoResume: boolean;
          initialAutoResumePressed: string | null;
        }>(`(() => {
          const pane = window.__activePane();
          const combo = pane?.querySelector('[data-testid="composer-model-combo"]');
          const ar = pane?.querySelector('[data-testid="composer-auto-resume-btn"]');
          return {
            hasCombo: Boolean(combo),
            hasModelBtn: Boolean(combo?.querySelector('.composer-model-btn')),
            hasEffortBtn: Boolean(combo?.querySelector('.composer-effort-btn')),
            hasAutoResume: Boolean(ar),
            initialAutoResumePressed: ar?.getAttribute('aria-pressed') ?? null,
          };
        })()`);
        assert.equal(composerAudit.hasCombo, true, "unified model+effort combo pill must exist");
        assert.equal(composerAudit.hasModelBtn, true, "combo must preserve .composer-model-btn");
        assert.equal(composerAudit.hasEffortBtn, true, "combo must preserve .composer-effort-btn");
        assert.equal(composerAudit.hasAutoResume, true, "auto-resume dynamic toggle must exist");
        assert.equal(composerAudit.initialAutoResumePressed, "false");

        await client.clickCenter('[data-testid="composer-auto-resume-btn"]');
        await new Promise((r) => setTimeout(r, 150));
        const afterToggleDiag = await client.evalVal<{ pressed: string | null }>(`({
          pressed: window.__activePane()?.querySelector('[data-testid="composer-auto-resume-btn"]')?.getAttribute('aria-pressed') ?? null,
        })`);
        assert.equal(afterToggleDiag.pressed, "true", "auto-resume toggle must flip aria-pressed to true");

        // 5. CRITICAL REGRESSION: HRP Card Expand Focus Stability under Pinned-Bottom + Simulated Streaming!
        // Make the viewport short enough (540px) so .chat-scroll genuinely overflows & pins to bottom,
        // ensuring pinned_bottom_drift / ResizeObserver WOULD fire if stick-to-bottom wasn't released.
        await client.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 540,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await new Promise((r) => setTimeout(r, 250));

        const preExpand = await client.evalVal<{
          hasFoldBtn: boolean;
          scrollable: boolean;
          scrollTop: number;
          maxScrollTop: number;
          cardTopInScroller: number;
          cardHeight: number;
          scrollerHeight: number;
        }>(`(() => {
          const pane = window.__activePane();
          const scroller = pane.querySelector('.chat-scroll');
          const card = pane.querySelector('.peer-row');
          const foldBtn = card?.querySelector('.peer-fold');
          // Pin to exact bottom first
          scroller.scrollTop = scroller.scrollHeight;
          const sr = scroller.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return {
            hasFoldBtn: Boolean(foldBtn),
            scrollable: scroller.scrollHeight > scroller.clientHeight + 20,
            scrollTop: scroller.scrollTop,
            maxScrollTop: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
            cardTopInScroller: cr.top - sr.top,
            cardHeight: cr.height,
            scrollerHeight: sr.height,
          };
        })()`);
        assert.equal(preExpand.hasFoldBtn, true, "long HRP card in t6 must have 展开全文 toggle");
        assert.equal(preExpand.scrollable, true, "chat-scroll must be scrollable at 540px height");

        // Click 展开全文 while pinned to bottom!
        await client.clickCenter('.peer-row .peer-fold');
        await new Promise((r) => setTimeout(r, 220));

        const postExpand = await client.evalVal<{
          expanded: boolean;
          cardHeight: number;
          cardTopInScroller: number;
          cardBottomInScroller: number;
          scrollerHeight: number;
          scrollTop: number;
          jumpBottomVisible: boolean;
        }>(`(() => {
          const pane = window.__activePane();
          const scroller = pane.querySelector('.chat-scroll');
          const card = pane.querySelector('.peer-row');
          const foldBtn = card.querySelector('.peer-fold');
          const sr = scroller.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return {
            expanded: foldBtn.getAttribute('aria-expanded') === 'true',
            cardHeight: cr.height,
            cardTopInScroller: cr.top - sr.top,
            cardBottomInScroller: cr.bottom - sr.top,
            scrollerHeight: sr.height,
            scrollTop: scroller.scrollTop,
            jumpBottomVisible: Boolean(pane.querySelector('.chat-jump-bottom')),
          };
        })()`);

        assert.equal(postExpand.expanded, true, "HRP card must expand");
        assert.ok(postExpand.cardHeight > preExpand.cardHeight + 60, "expanded HRP card must grow substantially");
        assert.ok(
          postExpand.cardTopInScroller >= 0 && postExpand.cardTopInScroller < postExpand.scrollerHeight - 40,
          `expanded HRP card header must stay visible in viewport (got top=${postExpand.cardTopInScroller}, vh=${postExpand.scrollerHeight})`,
        );
        assert.equal(postExpand.jumpBottomVisible, true, "expanding HRP card must release stick-to-bottom and reveal 回到底部 button");

        // Simulate live streaming rows arriving below the expanded HRP card (grows scrollHeight by 480px!)
        const afterStream = await client.evalVal<{
          scrollTopBefore: number;
          scrollTopAfter: number;
          cardTopBefore: number;
          cardTopAfter: number;
        }>(`(async () => {
          const pane = window.__activePane();
          const scroller = pane.querySelector('.chat-scroll');
          const col = pane.querySelector('.t3-chat-column');
          const card = pane.querySelector('.peer-row');
          const scrollTopBefore = scroller.scrollTop;
          const cardTopBefore = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

          const fakeStream = document.createElement('div');
          fakeStream.id = 'beta3-stream-probe';
          fakeStream.style.height = '480px';
          fakeStream.textContent = 'streaming...';
          col.appendChild(fakeStream);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 150));

          const scrollTopAfter = scroller.scrollTop;
          const cardTopAfter = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          fakeStream.remove();
          return { scrollTopBefore, scrollTopAfter, cardTopBefore, cardTopAfter };
        })()`);

        assert.ok(
          Math.abs(afterStream.scrollTopAfter - afterStream.scrollTopBefore) <= 2,
          `streaming growth MUST NOT yank scrollTop away from expanded HRP card (before=${afterStream.scrollTopBefore}, after=${afterStream.scrollTopAfter})`,
        );
        assert.ok(
          Math.abs(afterStream.cardTopAfter - afterStream.cardTopBefore) <= 2,
          `streaming growth MUST NOT shift expanded HRP card in viewport (before=${afterStream.cardTopBefore}, after=${afterStream.cardTopAfter})`,
        );

        // Collapse HRP card and verify anchor stays steady without jumping
        const topBeforeCollapse = await client.evalVal<number>(
          `(() => {
            const scroller = window.__activePane().querySelector('.chat-scroll');
            const card = window.__activePane().querySelector('.peer-row');
            return card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          })()`,
        );
        await client.clickCenter('.peer-row .peer-fold');
        await new Promise((r) => setTimeout(r, 180));
        const topAfterCollapse = await client.evalVal<number>(
          `(() => {
            const scroller = window.__activePane().querySelector('.chat-scroll');
            const card = window.__activePane().querySelector('.peer-row');
            return card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          })()`,
        );
        assert.ok(
          Math.abs(topAfterCollapse - topBeforeCollapse) <= 24,
          `collapsing HRP card must keep header steady (before=${topBeforeCollapse}, after=${topAfterCollapse})`,
        );

        // Restore full 1440x900 desktop viewport for visual screenshots + remaining checks
        await client.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 900,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await new Promise((r) => setTimeout(r, 200));

        // 6. Verify Bottom-Right Precision Telemetry strip & portal floating hover card
        await client.waitFor(`Boolean(document.querySelector('[data-testid="status-right-telemetry"]'))`, "bottom-right telemetry");
        await client.hoverCenter('[data-testid="status-fleet-pill"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="status-fleet-hover-card"]'))`, "fleet hover card");
        const fleetHoverRect = await client.evalVal<{ height: number; bottom: number; vh: number }>(`(() => {
          const el = document.querySelector('[data-testid="status-fleet-hover-card"]');
          const r = el.getBoundingClientRect();
          return { height: r.height, bottom: r.bottom, vh: window.innerHeight };
        })()`);
        assert.ok(fleetHoverRect.height > 40, `fleet hover card must be visibly rendered (h=${fleetHoverRect.height})`);
        assert.ok(fleetHoverRect.bottom <= fleetHoverRect.vh - 28, "fleet hover card must float cleanly above status bar");
        await client.capturePng("beta3-light-main-swarm-tree");
        // Move mouse away before opening popovers
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 600, y: 400 });

        // 7. Open Runtime Inspector -> Subs tab -> verify sleek Swarm Roster & toggle optional topology
        await client.evalVal(`(() => {
          window.dispatchEvent(new CustomEvent('pocket:open-runtime-inspector', {
            detail: { agentKey: 'dev-mac/hc:t6', tab: 'subs' },
          }));
        })()`);
        await client.waitFor(`Boolean(document.querySelector('[data-testid="swarm-hive-map"]'))`, "sleek Swarm Roster in popover");
        const graphInitiallyHidden = await client.evalVal<boolean>(
          `!document.querySelector('[data-testid="swarm-hive-graph"]')`,
        );
        assert.equal(graphInitiallyHidden, true, "SVG topology graph must stay collapsed by default for clean roster");
        await client.capturePng("beta3-light-swarm-roster");

        await client.clickCenter('[data-testid="swarm-roster-topo-toggle"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="swarm-hive-graph"]'))`, "optional topology expanded on click");
        await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });

        // 8. Open bottom-left Quota Overview -> Spend Tab -> verify jewel micro-squares, brand icons & floating hover card
        await client.clickCenter('[data-testid="status-quota-chip"]');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="qov-tab-spend"]'))`, "Spend tab button");
        await client.clickCenter('[data-testid="qov-tab-spend"]');
        await client.waitFor(`document.querySelectorAll('.spend-heat-cell').length >= 14`, "Spend heat cells rendered");

        const spendAudit = await client.evalVal<{
          cellWidth: number;
          nonTransparent: boolean;
          hasIcons: boolean;
        }>(`(() => {
          const cells = [...document.querySelectorAll('.spend-heat-cell')];
          const first = cells[0];
          const r = first.getBoundingClientRect();
          const nonTransparent = cells.some((c) => {
            const bg = getComputedStyle(c).backgroundColor;
            return bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
          });
          const tileIcons = document.querySelectorAll('.spend-tile-ic svg').length;
          return { cellWidth: r.width, nonTransparent, hasIcons: tileIcons >= 2 };
        })()`);
        assert.ok(spendAudit.cellWidth > 8 && spendAudit.cellWidth <= 22, `micro-squares should be jewel-scale (got ${spendAudit.cellWidth}px)`);
        assert.equal(spendAudit.nonTransparent, true, "heat cells must have non-transparent color");
        assert.equal(spendAudit.hasIcons, true, "Spend project/harness/model tiles must render real SVG icons");

        // Hover a heat cell to reveal floating frosted-glass spend hover card
        await client.hoverCenter('.spend-heat-cell:last-child');
        await client.waitFor(`Boolean(document.querySelector('[data-testid="spend-hover-card"]'))`, "floating Spend heat hover card");
        await client.capturePng("beta3-light-spend-hover");

        // 9. Dark mode verification & screenshot
        await client.evalVal(`(() => {
          document.documentElement.dataset.theme = 'dark';
          localStorage.setItem('herdr-pocket-theme', 'dark');
        })()`);
        await new Promise((r) => setTimeout(r, 150));
        await client.capturePng("beta3-dark-spend-hover");
        await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape" });
        await new Promise((r) => setTimeout(r, 150));
        await client.capturePng("beta3-dark-main-swarm-tree");
      } finally {
        client?.close();
        chromeProc?.kill("SIGKILL");
        server.close();
        try {
          rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // Chrome child process may briefly hold profile files on macOS after SIGKILL
        }
      }
    },
  );
});
