/**
 * Real Headless Chrome CDP E2E & Visual Verification suite for v0.3.26:
 * - Built `apps/desktop/dist/?mock=1` across Desktop Light 1440x900, Desktop Dark 1440x900,
 *   Narrow 860x640, and Mobile 390x844:
 *   - Multi-window bottom-left status quota chip (`5h` + `周`, 2 QuotaMicroRing SVGs, 0 clipping)
 *   - Remaining-first quota popover with pace ticks, inside viewport bounds
 *   - Settings 「电脑与中继」 default-on automatic collaboration switch, no duplicate in 「实验性功能」
 *   - Mobile Settings 「实验性功能」 sub-pane parity at 390x844
 *   - Strict `ui-component-rules.md` DOM checks (0 native <select>, 0 native checkboxes, 0 Emoji)
 * - Design blueprint `docs/design/v0326-ui-craft-blueprint.html` in Light & Dark modes.
 *
 * Set `HERDR_VERIFY_SCREENSHOT_DIR=/abs/dir` to save real PNG screenshots for visual inspection.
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
const BLUEPRINT_FILE = path.resolve(REPO_ROOT, "docs/design/v0326-ui-craft-blueprint.html");
const HOSTD_PKG_PATH = path.resolve(REPO_ROOT, "apps/hostd/package.json");
const hostdRequire = createRequire(HOSTD_PKG_PATH);
const WsClient = hostdRequire("ws");

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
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
  ".jpg": "image/jpeg",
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

describe("V326-CHROME-01: Real Headless Chrome multi-resolution Light/Dark & Mobile E2E", () => {
  test("verifies multi-window quota strip, pace-tick popover, Experimental HRP Auto-Collab settings, and design blueprint", async (t) => {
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

    const profileDir = mkdtempSync(path.join(tmpdir(), "hp-v326-chrome-"));
    const distServer = startStaticServer(DESKTOP_DIST_DIR);
    await new Promise<void>((r) => distServer.listen(0, "127.0.0.1", r));
    const distPort = (distServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${distPort}/?mock=1`;

    const blueprintServer = startStaticServer(path.dirname(BLUEPRINT_FILE));
    await new Promise<void>((r) => blueprintServer.listen(0, "127.0.0.1", r));
    const blueprintPort = (blueprintServer.address() as AddressInfo).port;
    const blueprintUrl = `http://127.0.0.1:${blueprintPort}/${path.basename(BLUEPRINT_FILE)}`;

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
      const consoleErrors: string[] = [];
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
          pageErrors.push(String(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || "exception"));
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          const txt = (msg.params?.args ?? []).map((a: any) => String(a.value ?? a.description ?? "")).join(" ");
          consoleErrors.push(txt);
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
          throw new Error(`Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
        }
        return res?.result?.value as T;
      };

      const waitForExpr = async <T = any>(expression: string, timeoutMs = 8_000, label = expression): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const val = await evalVal<T>(expression);
          if (val) return val;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for: ${label} | pageErrors=${JSON.stringify(pageErrors)}`);
      };

      const settle = async () => {
        await evalVal(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50))))`);
      };

      const resize = async (width: number, height: number, mobile = false) => {
        await cdp("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          screenWidth: width,
          screenHeight: height,
          deviceScaleFactor: mobile ? 2 : 1,
          mobile,
          dontSetVisibleSize: false,
        });
        await waitForExpr(`window.innerWidth === ${width}`, 4_000, `resize to ${width}x${height}`);
        await settle();
      };

      const clickSelector = async (selector: string) => {
        const pt = await evalVal<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(pt, `Expected visible clickable element matching ${selector}`);
        await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      };

      const captureShot = async (name: string) => {
        if (!shotDir) return;
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        if (shot?.data) {
          writeFileSync(path.join(shotDir, `${name}.png`), Buffer.from(shot.data, "base64"));
        }
      };

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Page.bringToFront");
      await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: "light" }],
      });
      await cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          (() => {
            if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeV326",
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
      await resize(1440, 900);
      await cdp("Page.navigate", { url: baseUrl });
      await cdp("Page.bringToFront");

      await waitForExpr(
        `document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length === 1`,
        10_000,
        "status-quota-chip mounted",
      );
      await settle();

      // 1. Desktop Light 1440x900: dual-window quota chip (`5h` + `周`, 2 rings, 0 overflow)
      const chipSnap = await evalVal<{
        text: string;
        ringCount: number;
        scrollW: number;
        clientW: number;
      }>(`(() => {
        const chip = document.querySelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
        return {
          text: (chip.textContent || '').trim(),
          ringCount: chip.querySelectorAll('.v3-quota-micro-ring').length,
          scrollW: chip.scrollWidth,
          clientW: chip.clientWidth,
        };
      })()`);
      assert.match(chipSnap.text, /5h/, `Expected 5h window tag in dual chip, got: ${chipSnap.text}`);
      assert.match(chipSnap.text, /周/, `Expected 周 window tag in dual chip, got: ${chipSnap.text}`);
      assert.equal(chipSnap.ringCount, 2, `Expected 2 QuotaMicroRing SVGs in dual chip, got ${chipSnap.ringCount}`);
      assert.ok(chipSnap.scrollW <= chipSnap.clientW + 2, `Chip clipped: ${chipSnap.scrollW} > ${chipSnap.clientW}`);
      assert.equal(EMOJI_RE.test(chipSnap.text), false, "Quota chip must contain zero emoji");

      // Open quota popover & verify remaining-first bar + pace ticks + viewport bounds
      await clickSelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 5_000, "quota popover opened");
      await settle();
      await captureShot("01-desktop-light-quota-popover");

      const popSnap = await evalVal<{
        top: number;
        bottom: number;
        left: number;
        right: number;
        scrollW: number;
        clientW: number;
        barCount: number;
        paceCount: number;
      }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const r = pop.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          scrollW: pop.scrollWidth,
          clientW: pop.clientWidth,
          barCount: pop.querySelectorAll('.qov-bar-fill').length,
          paceCount: pop.querySelectorAll('.qov-pace-tick').length,
        };
      })()`);
      assert.ok(popSnap.top >= 0 && popSnap.bottom <= 900, `Popover vertical clip: [${popSnap.top}, ${popSnap.bottom}]`);
      assert.ok(popSnap.left >= 0 && popSnap.right <= 1440, `Popover horizontal clip: [${popSnap.left}, ${popSnap.right}]`);
      assert.ok(popSnap.scrollW <= popSnap.clientW + 2, `Popover horizontal overflow: ${popSnap.scrollW} > ${popSnap.clientW}`);
      assert.ok(popSnap.barCount >= 3, `Expected >=3 quota bars in popover, got ${popSnap.barCount}`);
      assert.ok(popSnap.paceCount >= 1, `Expected >=1 pace tick in popover, got ${popSnap.paceCount}`);

      // Experimental contains only opt-ins. The HRP switch now belongs to Machines.
      await clickSelector('[data-testid="quota-popover-open-settings"]');
      await waitForExpr(`Boolean(document.querySelector('[data-section="experimental"]'))`, 5_000, "Settings experimental nav item");
      await clickSelector('[data-section="experimental"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="experimental-settings-pane"]'))`, 5_000, "ExperimentalPane mounted");
      await settle();
      await captureShot("02-desktop-light-experimental");

      const auditLabs = async () => {
        const pane = 'document.querySelector(\'[data-testid="experimental-settings-pane"]\')';
        const switches = await evalVal<string[]>(`Array.from(${pane}.querySelectorAll('[role="switch"]'), el => el.dataset.testid)`);
        for (const id of ["exp-live-avatar-diy-switch", "exp-tea-house-switch"]) {
          assert.equal(switches.filter(value => value === id).length, 1, id);
        }
        assert.equal(await evalVal(`Boolean(${pane}.querySelector('[data-testid="exp-graduated-fold"], [data-testid="exp-hrp-sync-btn"]'))`), false);
      };
      await auditLabs();
      const expSnap = await evalVal<{
        nativeSelects: number;
        nativeCheckboxes: number;
        scrollW: number;
        clientW: number;
        text: string;
      }>(`(() => {
        const pane = document.querySelector('[data-testid="experimental-settings-pane"]');
        return {
          nativeSelects: pane.querySelectorAll('select').length,
          nativeCheckboxes: pane.querySelectorAll('input[type="checkbox"]').length,
          scrollW: pane.scrollWidth,
          clientW: pane.clientWidth,
          text: (pane.textContent || '').trim(),
        };
      })()`);
      assert.equal(expSnap.nativeSelects, 0);
      assert.equal(expSnap.nativeCheckboxes, 0);
      assert.ok(expSnap.scrollW <= expSnap.clientW + 2, `ExperimentalPane overflow: ${expSnap.scrollW} > ${expSnap.clientW}`);
      assert.equal(EMOJI_RE.test(expSnap.text), false, "ExperimentalPane must contain zero emoji");

      await clickSelector('[data-section="machines"]');
      await clickSelector('[data-testid="machines-advanced-disclosure-toggle"]');
      const autoCollab = '[data-testid="machines-graduated-section"] button[role="switch"][data-testid="machines-hrp-auto-collab-switch"]';
      const current = `document.querySelector(${JSON.stringify(autoCollab)})?.getAttribute("aria-checked")`;
      await waitForExpr(`Boolean(${current})`);
      assert.equal(await evalVal(current), "true", "experimental.hrpAutoCollab must default to checked=true");
      for (const enabled of [false, true]) {
        await settle();
        await clickSelector(autoCollab);
        await waitForExpr(`${current} === "${enabled}" && JSON.parse(localStorage.getItem("herdr-pocket-client-config") || "{}").experimental?.hrpAutoCollab === ${enabled}`);
      }
      await clickSelector('[data-section="experimental"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="experimental-settings-pane"]'))`);
      await auditLabs();

      // 2. Desktop Dark 1440x900
      await evalVal(`document.documentElement.dataset.theme = "dark"`);
      await settle();
      await captureShot("03-desktop-dark-experimental");

      // Close settings & check Dark quota popover + Narrow 860x640 resize
      await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await waitForExpr(`!document.querySelector('.settings-frame')`, 4_000, "settings closed");
      await clickSelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 4_000, "dark quota popover");
      await settle();
      await captureShot("04-desktop-dark-quota-popover");

      await resize(860, 640);
      const narrowPop = await evalVal<{ top: number; bottom: number; right: number; scrollW: number; clientW: number }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const r = pop.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, right: r.right, scrollW: pop.scrollWidth, clientW: pop.clientWidth };
      })()`);
      assert.ok(narrowPop.top >= 0 && narrowPop.bottom <= 640 && narrowPop.right <= 860, `Narrow popover out of bounds: ${JSON.stringify(narrowPop)}`);
      assert.ok(narrowPop.scrollW <= narrowPop.clientW + 2, "Narrow popover horizontal overflow");

      // 3. Mobile 390x844 Settings -> Experimental parity
      await evalVal(`(() => {
        delete document.documentElement.dataset.theme;
        const cur = JSON.parse(localStorage.getItem("herdr-pocket-client-prefs-v1") || "{}");
        cur.theme = "light";
        cur.h5LayoutMode = "mobile";
        localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify(cur));
        return true;
      })()`);
      await resize(390, 844, true);
      await cdp("Page.navigate", { url: baseUrl });
      await cdp("Page.bringToFront");
      // The 4-tab phone layout exposes Settings directly via Tab 4 → 关于与实验 → 实验室.
      for (const id of ["mp-exp-tab-settings", "phone-setting-about", "phone-setting-labs"]) {
        const selector = `[data-testid="${id}"]`;
        await waitForExpr(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        await settle();
        await clickSelector(selector);
      }
      await waitForExpr(`Boolean(document.querySelector('[data-testid="experimental-settings-pane"]'))`);
      await settle();
      await auditLabs();
      await captureShot("05-mobile-390-experimental");

      const mobOverflow = await evalVal<{ scrollW: number; clientW: number }>(`(() => {
        const el = document.querySelector('[data-testid="experimental-settings-pane"]');
        return { scrollW: el.scrollWidth, clientW: el.clientWidth };
      })()`);
      assert.ok(mobOverflow.scrollW <= mobOverflow.clientW + 2, `Mobile 390px experimental overflow: ${JSON.stringify(mobOverflow)}`);

      // 4. Design Blueprint (Light & Dark)
      if (existsSync(BLUEPRINT_FILE)) {
        await resize(1440, 900, false);
        await cdp("Page.navigate", { url: blueprintUrl });
        await waitForExpr(`document.readyState === 'complete' && document.body.children.length > 0`, 6_000, "blueprint loaded");
        await settle();
        await captureShot("06-blueprint-light");
        await evalVal(`document.documentElement.dataset.theme = "dark"`);
        await settle();
        await captureShot("07-blueprint-dark");
      }

      assert.deepEqual(pageErrors, [], `Zero uncaught page errors expected, got: ${JSON.stringify(pageErrors)}`);
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
      if (proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      distServer.close();
      blueprintServer.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
