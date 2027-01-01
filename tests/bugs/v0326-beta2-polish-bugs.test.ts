/**
 * Real Headless Chrome CDP E2E & Visual Verification suite for v0.3.26-beta.2:
 * - Right-edge DeepSeek-style clickable ChatTurnRail (0px text overlap, pointer-events:none preview, jump)
 * - Separated Copy + Rewind action pills & user-select:text on UserRow
 * - Compact single-line alert pill + `订阅 | 花费` switcher + bespoke API Spend Heat-Grid & Project Map
 * - All 4 interactive PocketSwitch controls in their formal Machines and Look panes
 * - Streamlined QuotasPane with 4 KPI values & SpendOverviewPanel in Light and Dark themes
 * - Strict ui-component-rules.md compliance (0 native <select>, 0 native checkboxes, 0 Emoji, 0 page errors)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const DESKTOP_DIST_DIR = path.resolve(REPO_ROOT, "apps/desktop/dist");
const HOSTD_PKG_PATH = path.resolve(REPO_ROOT, "apps/hostd/package.json");
const hostdRequire = createRequire(HOSTD_PKG_PATH);
const WsClient = hostdRequire("ws");

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

function startStaticServer(rootDir: string) {
  return createServer((req, res) => {
    const rawPath = (req.url || "/").split("?")[0] || "/";
    const rel = rawPath === "/" ? "index.html" : rawPath.replace(/^\/+/, "");
    const abs = path.resolve(rootDir, rel);
    if (!abs.startsWith(rootDir)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const fallback = path.join(rootDir, "index.html");
    const target = existsSync(abs) && statSync(abs).isFile() ? abs : fallback;
    if (!existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404).end("Not Found");
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(readFileSync(target));
  });
}

describe("V326-BETA2-CHROME: TurnRail v2, Copy+Rewind, 4 Experimental Switches & Spend Heat-Grid", () => {
  test("verifies live DOM geometry, interactivity, and Light/Dark visual craft in real Chrome", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }
    if (!existsSync(path.join(DESKTOP_DIST_DIR, "index.html"))) {
      t.skip("apps/desktop/dist/index.html is not built on this runner");
      return;
    }

    const shotDir = process.env.HERDR_VERIFY_SCREENSHOT_DIR?.trim() || "";
    if (shotDir) mkdirSync(shotDir, { recursive: true });

    const profileDir = mkdtempSync(path.join(tmpdir(), "hp-v326b2-chrome-"));
    const distServer = startStaticServer(DESKTOP_DIST_DIR);
    await new Promise<void>((r) => distServer.listen(0, "127.0.0.1", r));
    const distPort = (distServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${distPort}/?mock=1`;

    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        "--window-size=1440,900",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.resume();

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once("exit", () => resolve());
    });

    let ws: any = null;
    const pending = new Map<
      number,
      { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    const rejectAllPending = (reason: string) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    try {
      const wsUrl = await new Promise<string>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 10s")), 10_000);
        let stderrBuf = "";
        proc.stderr.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
          const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
          if (m?.[1]) {
            clearTimeout(timer);
            resolveReady(m[1]);
          }
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`Chrome exited early (${code}): ${stderrBuf.slice(0, 400)}`));
        });
      });

      const debugPort = Number(new URL(wsUrl).port);
      const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        headers: { Connection: "close" },
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json())) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      assert.ok(pageTarget?.webSocketDebuggerUrl, "CDP page target must exist");

      ws = new WsClient(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once("error", (err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      let cdpId = 0;
      const pageErrors: string[] = [];
      ws.on("close", () => rejectAllPending("CDP WebSocket closed unexpectedly"));
      ws.on("error", (err: Error) => rejectAllPending(`CDP WebSocket error: ${err.message}`));
      ws.on("message", (raw: Buffer) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") {
          pageErrors.push(String(msg.params?.exceptionDetails?.exception?.description || "exception"));
        }
      });

      const cdp = (method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000) =>
        new Promise<any>((resolve, reject) => {
          const id = ++cdpId;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const evalVal = async <T = any>(expression: string): Promise<T> => {
        const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (res?.exceptionDetails) {
          throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res?.result?.value as T;
      };

      const waitFor = async <T>(expression: string, label: string, timeoutMs = 6_000): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        let last: any = null;
        while (Date.now() < deadline) {
          last = await evalVal(expression);
          if (last) return last as T;
          await new Promise((r) => setTimeout(r, 80));
        }
        const diag = await evalVal(`({ title: document.title, classes: [...document.querySelectorAll('[class*="chat"], [class*="pane"]')].slice(0, 8).map(e => e.className), text: (document.body?.innerText || '').slice(0, 260) })`).catch(() => null);
        throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)}, pageErrors=${JSON.stringify(pageErrors)}, diag=${JSON.stringify(diag)})`);
      };

      const snap = async (filename: string) => {
        if (!shotDir) return;
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        writeFileSync(path.join(shotDir, filename), Buffer.from(shot.data, "base64"));
      };

      const setViewport = async (width: number, height: number, dark = false) => {
        await cdp("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
        });
        await evalVal(`(() => {
          document.documentElement.dataset.theme = ${JSON.stringify(dark ? "dark" : "light")};
          document.documentElement.style.colorScheme = ${JSON.stringify(dark ? "dark" : "light")};
          return true;
        })()`);
        await new Promise((r) => setTimeout(r, 150));
      };

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Page.bringToFront");
      await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          (() => {
            if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeBeta2",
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
      await setViewport(1440, 900, false);
      await cdp("Page.navigate", { url: baseUrl });

      // 1. Wait for status quota chip, open mock Antigravity Swarm agent (`t6`) via real mouse click, verify Swarm Hive Bar + <hc> Peer Bubble + TurnRail v2 + Copy/Rewind
      await waitFor(`Boolean(document.querySelector('[data-testid="status-quota-chip"]'))`, "status-quota-chip");
      // Each retained tab remembers its own focused pane, even when inert. Only the
      // active tab and its visible chat layer can provide evidence for this click.
      const t6 = '.v3-agent[data-agent-key="dev-mac/hc:t6"]';
      const focused = ".v3-tab-layer.is-active .v3-pane.is-focused";
      const chat = `${focused} .chat-pane-layer.is-active`;
      const t6Pt = await waitFor<{ x: number; y: number }>(`(() => {
        const el = document.querySelector('${t6}');
        if (!el?.textContent.includes('动态思考等级')) return null;
        el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return r.width && r.height && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`, "sidebar Antigravity agent t6 row must have an unobstructed center");
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: t6Pt.x, y: t6Pt.y, button: "left", clickCount: 1 });
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: t6Pt.x, y: t6Pt.y, button: "left", clickCount: 1 });
      await waitFor(
        `Boolean(document.querySelector('${t6}.selected')) &&
          (document.querySelector('${focused} .v3-pane-name')?.textContent || '').includes('动态思考等级')`,
        "focused pane switched to Antigravity t6",
      );
      await evalVal(`(() => {
        const pane = document.querySelector('${focused}');
        if (pane?.querySelector('.chat-pane-layer.is-active')) return 'already-chat';
        pane?.querySelector('button[aria-label="切换到对话视图"]')?.click();
        return 'clicked-chat';
      })()`);
      await waitFor(`Boolean(document.querySelector('${chat} .chat-scroll'))`, "focused chat-scroll container");
      await waitFor(`document.querySelectorAll('${chat} .chat-turn-tick').length >= 3`, "clickable turn rail ticks");
      await waitFor(`document.querySelectorAll('${chat} .peer-row').length >= 1`, "left peer bubble from <hc> envelope");
      // Per explicit UX feedback (image-12.png), Antigravity Swarm renders as a clean list-native tree in the sidebar
      // and unified roster in the inspector — NEVER an ugly yellow top-of-chat banner strip.
      const hasLegacyYellowBar = await evalVal<boolean>(`Boolean(document.querySelector('${focused} [data-testid="chat-swarm-hive-bar"]'))`);
      assert.equal(hasLegacyYellowBar, false, "top-of-chat yellow Swarm bar must NOT exist");
      await waitFor(`Boolean(document.querySelector('${t6} [data-testid="sidebar-swarm-toggle"]'))`, "list-native Sidebar Swarm toggle");

      // Verify raw `<hc` tag never leaked into rendered chat text
      const hasRawHcTag = await evalVal<boolean>(`document.querySelector('${chat} .chat-scroll').textContent.includes('<hc ')`);
      assert.equal(hasRawHcTag, false, "raw <hc from=...> tag must be stripped when rendered as left peer bubble");

      const chatAudit = await evalVal<{
        tickCount: number;
        allButtons: boolean;
        railOnRight: boolean;
        overlapCount: number;
        copyBtnCount: number;
        rewindBtnCount: number;
        userSelectText: boolean;
        firstTickCenter: { x: number; y: number } | null;
      }>(`(() => {
        const layer = document.querySelector('${chat}');
        const rail = layer.querySelector('[data-testid="chat-turn-rail"]');
        const scroller = layer.querySelector('.chat-scroll');
        const ticks = [...layer.querySelectorAll('.chat-turn-tick')];
        const railRect = rail ? rail.getBoundingClientRect() : null;
        const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
        let overlapCount = 0;
        if (railRect) {
          const textEls = [...scroller.querySelectorAll('.bubble, .peer-row')];
          for (const el of textEls) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.right > railRect.left + 1 && r.bottom > railRect.top && r.top < railRect.bottom) {
              overlapCount += 1;
            }
          }
        }
        const firstTick = ticks[0];
        const ft = firstTick ? firstTick.getBoundingClientRect() : null;
        const userBubble = scroller.querySelector('.bubble-row.user .bubble.user');
        return {
          tickCount: ticks.length,
          allButtons: ticks.every((t) => t.tagName === 'BUTTON'),
          railOnRight: Boolean(railRect && scrollerRect && railRect.left > scrollerRect.left + scrollerRect.width * 0.7),
          overlapCount,
          copyBtnCount: scroller.querySelectorAll('[aria-label="复制消息"]').length,
          rewindBtnCount: scroller.querySelectorAll('[aria-label="回退到此处"]').length,
          userSelectText: userBubble ? getComputedStyle(userBubble).userSelect === 'text' : false,
          firstTickCenter: ft ? { x: ft.left + ft.width / 2, y: ft.top + ft.height / 2 } : null,
        };
      })()`);

      assert.ok(chatAudit.tickCount >= 2, `expected >= 2 ticks, got ${chatAudit.tickCount}`);
      assert.equal(chatAudit.allButtons, true, "every turn tick must be a clickable <button>");
      assert.equal(chatAudit.railOnRight, true, "turn rail must sit cleanly on the right edge");
      assert.equal(chatAudit.overlapCount, 0, "turn rail must NEVER overlap chat bubbles");
      assert.ok(chatAudit.copyBtnCount >= 1, "UserRow must render Copy button");
      assert.ok(chatAudit.rewindBtnCount >= 1, "UserRow must render Rewind button");
      assert.equal(chatAudit.userSelectText, true, "UserRow bubble text must be user-select: text");

      // Hover first tick to verify single gliding pointer-events:none preview card
      if (chatAudit.firstTickCenter) {
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: chatAudit.firstTickCenter.x,
          y: chatAudit.firstTickCenter.y,
        });
        await waitFor(`Boolean(document.querySelector('${chat} [data-testid="chat-turn-preview"]'))`, "chat-turn-preview");
        const previewCheck = await evalVal<{ pointerEvents: string; textLen: number }>(`(() => {
          const p = document.querySelector('${chat} [data-testid="chat-turn-preview"]');
          if (!p) return null;
          return { pointerEvents: getComputedStyle(p).pointerEvents, textLen: (p.textContent || '').trim().length };
        })()`);
        assert.equal(previewCheck.pointerEvents, "none", "hover preview must have pointer-events: none");
        assert.ok(previewCheck.textLen > 2, "hover preview must show prompt content");
      }
      await snap("beta2-01-chat-light.png");

      // Move pointer away to dismiss hover preview before popover checks
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100 });
      await new Promise((r) => setTimeout(r, 120));

      // 2. Open bottom-left QuotaOverviewPopover -> check slim alert pill & switch to `花费` tab
      await evalVal(`document.querySelector('[data-testid="status-quota-chip"]')?.click()`);
      await waitFor(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, "quota popover");
      const popoverAudit = await evalVal<{
        hasQuotasTab: boolean;
        hasSpendTab: boolean;
        alertHeight: number;
      }>(`(() => {
        const banner = document.querySelector('[data-testid="qov-alert-banner"]');
        return {
          hasQuotasTab: Boolean(document.querySelector('[data-testid="qov-tab-quotas"]')),
          hasSpendTab: Boolean(document.querySelector('[data-testid="qov-tab-spend"]')),
          alertHeight: banner ? Math.round(banner.getBoundingClientRect().height) : 0,
        };
      })()`);
      assert.equal(popoverAudit.hasQuotasTab, true);
      assert.equal(popoverAudit.hasSpendTab, true);
      if (popoverAudit.alertHeight > 0) {
        assert.ok(popoverAudit.alertHeight <= 38, `alert pill must stay compact single-line (got ${popoverAudit.alertHeight}px)`);
      }
      await snap("beta2-02-popover-quotas-light.png");

      await evalVal(`document.querySelector('[data-testid="qov-tab-spend"]')?.click()`);
      await waitFor(`Boolean(document.querySelector('[data-testid="qov-spend-panel"]'))`, "popover spend panel");
      await waitFor(`document.querySelectorAll('[data-testid="spend-heat-grid"] .spend-heat-cell').length >= 7`, "spend heat cells");
      const spendColors = await evalVal<{ lv4Bg: string; slot0Bg: string }>(`(() => {
        const c4 = document.querySelector('[data-testid="qov-spend-panel"] .spend-heat-cell.lv-4');
        const s0 = document.querySelector('[data-testid="qov-spend-panel"] .spend-prop-seg.slot-0');
        return {
          lv4Bg: c4 ? getComputedStyle(c4).backgroundColor : '',
          slot0Bg: s0 ? getComputedStyle(s0).backgroundColor : '',
        };
      })()`);
      assert.notEqual(spendColors.lv4Bg, "rgba(0, 0, 0, 0)", "heat-grid lv-4 cell must render visible non-transparent fill");
      assert.notEqual(spendColors.slot0Bg, "rgba(0, 0, 0, 0)", "proportion bar slot-0 must render visible non-transparent fill");
      await snap("beta2-03-popover-spend-light.png");

      // 3. Open Settings -> QuotasPane (verify 4 KPIs + SpendOverviewPanel + concise copy)
      await evalVal(`document.querySelector('[data-testid="quota-popover-open-settings"]')?.click()`);
      await waitFor(`Boolean(document.querySelector('[data-testid="quotas-pane"]'))`, "quotas pane");
      await waitFor(`Boolean(document.querySelector('[data-testid="quotas-spend-panel"]'))`, "quotas spend panel");

      const quotasAudit = await evalVal<{
        kpis: string[];
        heatCells: number;
        projectTiles: number;
        nativeControls: number;
        hasEmoji: boolean;
      }>(`(() => {
        const pane = document.querySelector('[data-testid="quotas-pane"]');
        const text = pane ? pane.textContent || '' : '';
        return {
          kpis: [...pane.querySelectorAll('[data-testid="quotas-kpi-grid"] > :not([aria-hidden="true"])')]
            .filter(el => el.getClientRects().length)
            .map(el => el.innerText.trim()),
          heatCells: pane.querySelectorAll('[data-testid="quotas-spend-panel"] .spend-heat-cell').length,
          projectTiles: pane.querySelectorAll('[data-testid="quotas-spend-panel"] .spend-tile').length,
          nativeControls: pane ? pane.querySelectorAll('select, input[type="checkbox"]').length : 0,
          hasEmoji: ${EMOJI_RE.toString()}.test(text),
        };
      })()`);
      // The summary now shares a line with sync status. Require all four distinct
      // counts from the full demo, not separators or a fifth status label.
      const metrics = quotasAudit.kpis.map(value => /^\d+\s*(台在线|账号|窗口|项预警)$/.exec(value)?.[1]).filter(Boolean);
      assert.deepEqual(metrics, ["台在线", "账号", "窗口", "项预警"], `QuotasPane KPIs: ${quotasAudit.kpis.join(" | ")}`);
      assert.ok(quotasAudit.heatCells >= 7, "QuotasPane must render spend heat-grid cells");
      assert.ok(quotasAudit.projectTiles >= 2, "QuotasPane must render project spend tiles");
      assert.equal(quotasAudit.nativeControls, 0, "QuotasPane must have 0 native controls");
      assert.equal(quotasAudit.hasEmoji, false, "QuotasPane must have 0 emoji");
      await snap("beta2-04-quotas-pane-light.png");

      // 4. Keep the four default-on controls bound to their original saved preferences.
      const openSection = async (section: "machines" | "look" | "experimental") => {
        await evalVal(`document.querySelector('.sf-nav-item[data-section="${section}"]').click()`);
        await waitFor(`Boolean(document.querySelector('.sf-nav-item[data-section="${section}"][aria-current="page"]'))`, section);
      };
      const groups = [
        ["machines", [
          ["machines-hrp-auto-collab-switch", "hrpAutoCollab"],
          ["machines-swarm-hive-switch", "swarmHiveView"],
          ["machines-dsh-tui-switch", "dshTuiAdapter"],
        ]],
        ["look", [["look-chat-turn-rail-switch", "chatTurnRail"]]],
      ] as const;
      for (const [section, switches] of groups) {
        await openSection(section);
        for (const [id, key] of switches) {
          const button = `document.querySelector('.sf-body button[role="switch"][data-testid="${id}"]:enabled')`;
          await waitFor(`Boolean(${button})`, id);
          assert.equal(await evalVal(`${button}.getAttribute("aria-checked")`), "true", id);
          for (const enabled of [false, true]) {
            const point = await waitFor<{ x: number; y: number }>(`(() => {
              const el = ${button};
              if (!el) return null;
              el.scrollIntoView({ block: "center", behavior: "instant" });
              const r = el.getBoundingClientRect();
              const x = r.left + r.width / 2, y = r.top + r.height / 2;
              return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
            })()`, id + " unobstructed center");
            for (const type of ["mousePressed", "mouseReleased"]) {
              await cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
            }
            await waitFor(`${button}?.getAttribute("aria-checked") === "${enabled}" &&
              JSON.parse(localStorage.getItem("herdr-pocket-client-config") || "{}").experimental?.${key} === ${enabled}`,
              id + " persisted " + enabled);
          }
        }
      }
      await openSection("experimental");
      const pane = `document.querySelector('[data-testid="experimental-settings-pane"]')`;
      await waitFor(`Boolean(${pane})`, "experimental pane");
      const switches = await evalVal<string[]>(`Array.from(${pane}.querySelectorAll('[role="switch"]'), el => el.dataset.testid)`);
      for (const id of ["exp-live-avatar-diy-switch", "exp-tea-house-switch"]) {
        assert.equal(switches.filter(value => value === id).length, 1, id);
      }
      assert.equal(await evalVal(`Boolean(${pane}.querySelector('[data-testid="exp-graduated-fold"]'))`), false);
      await snap("beta2-05-experimental-light.png");

      // 5. Switch back to QuotasPane in Dark mode and capture screenshot
      await evalVal(`(() => {
        const btns = [...document.querySelectorAll('button')];
        const q = btns.find((b) => (b.textContent || '').includes('订阅与额度'));
        q?.click();
      })()`);
      await waitFor(`Boolean(document.querySelector('[data-testid="quotas-pane"]'))`, "quotas pane dark");
      await setViewport(1440, 900, true);
      await snap("beta2-06-quotas-dark.png");

      assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      try { ws?.close(); } catch {}
      try { proc.kill("SIGTERM"); } catch {}
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
      try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch {}
      distServer.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
