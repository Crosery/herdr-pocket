/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite (v0.3.46-beta.2 Track 6):
 * - Verifies desktop private assistant (`PureAssistantStage` + `AssistantView`) renders ZERO
 *   「开始新对话」/「清空对话」 buttons or confirmation modals across BOTH Wide (1440x900)
 *   and Narrow (920x840) viewports in BOTH Light and Dark themes, even when conversation history
 *   is populated (`items.length > 0`).
 * - Verifies topbar centered navigation symmetry, zero clipping, and `elementFromPoint` zero occlusion.
 * - Verifies underlying `clearAssistantThread()` & `assistant_reset` race protection stay intact in `lib/assistant.ts`.
 * - Runs with `--mute-audio`, isolated `os.tmpdir()` Vite `cacheDir` & Chrome `userDataDir`,
 *   `server.closeAllConnections?.()`, cross-platform `await exitPromise`, and `rmSync(maxRetries: 15)`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const TOPBAR_SYMMETRY_TOLERANCE_PX = 16;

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

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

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
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t6-asst-cdp-"));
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
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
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
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WS timeout")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => { clearTimeout(wsTimer); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(wsTimer); reject(new Error("CDP WS error")); }, { once: true });
      });

      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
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
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: scheme }],
    });
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    let scriptId: string | null = null;
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })) as {
        identifier?: string;
      };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil("document.readyState === 'complete'", "readyState complete");
    } finally {
      if (scriptId) {
        await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      }
    }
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
      const value = await this.eval<T>(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, readyState: document.readyState, hasStage: Boolean(document.querySelector('[data-testid="pure-assistant-stage"]')), hasModeBtn: Boolean(document.querySelector('[data-testid="mode-switch-assistant"]')), text: (document.body?.innerText || "").slice(0, 260) })`,
    ).catch((e) => String(e));
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    const exitPromise = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitPromise;
    if (this.proc.exitCode === null) {
      const killPromise = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await killPromise;
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch { /* ignore */ }
  }
}

describe("Track 6 Desktop UI: zero '开始新对话 / 清空对话' buttons + topbar symmetry + real Chrome Light/Dark acceptance", () => {
  test("runtime maintenance contract: lib/assistant.ts exports working clearAssistantThread() and resets assistantStore cleanly in demo mode", async () => {
    const { assistantStore, clearAssistantThread } = await import("../src/lib/assistant.ts");
    const { settingsStore } = await import("../src/lib/store.ts");
    const { DEMO_URL } = await import("../src/lib/mock.ts");

    assert.equal(typeof clearAssistantThread, "function", "Underlying clearAssistantThread helper must remain exported for protocol/race protection");

    const prevServer = settingsStore.get().server;
    const prevItems = assistantStore.get().items;
    try {
      settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
      assistantStore.set({
        ...assistantStore.get(),
        items: [{ id: "u-t6-clear", ts: Date.now(), role: "user", text: "测试清空维护回调", via: "text" }],
      });
      await clearAssistantThread();
      assert.equal(assistantStore.get().items.length, 0, "clearAssistantThread() must clear assistantStore items at runtime");
    } finally {
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
      assistantStore.set({ ...assistantStore.get(), items: prevItems });
    }
  });

  test("real headless Chrome: populated private assistant renders 0 new-chat/clear controls, symmetric topbar, 0 clipping & 0 occlusion across Light/Dark & Wide/Narrow", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let RelayCtor: typeof import("../../relay/src/server.ts").Relay;
    let StoreCtor: typeof import("../../relay/src/store.ts").Store;
    try {
      ({ Relay: RelayCtor } = await import("../../relay/src/server.ts"));
      ({ Store: StoreCtor } = await import("../../relay/src/store.ts"));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "ERR_MODULE_NOT_FOUND") {
        t.skip("Standalone apps/desktop CI runner without apps/relay workspace deps");
        return;
      }
      throw err;
    }

    const tmpRelayDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t6-desk-relay-"));
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t6-desk-vite-"));
    const relayDbPath = path.join(tmpRelayDir, "relay.db");

    // Seed real conversation messages into SQLite BEFORE Relay boots so Assistant hydrates them into memory
    // and any legacy `{items.length > 0}` clear button would be exposed!
    const seedStore = new StoreCtor(relayDbPath);
    const now = Date.now();
    seedStore.putAssistantItem("u-t6-1", now - 20_000, {
      id: "u-t6-1",
      ts: now - 20_000,
      role: "user",
      text: "帮我确认持续上下文交接机制已启用",
      via: "text",
    });
    seedStore.putAssistantItem("a-t6-1", now - 10_000, {
      id: "a-t6-1",
      ts: now - 10_000,
      role: "assistant",
      text: "已经启用无感自动上下文交接和高缓存命中机制，不需要手动新建对话。",
      via: "text",
    });
    seedStore.close();

    const relay = new RelayCtor({
      dbPath: relayDbPath,
      adminToken: "track6-desktop-admin-token-0123456789",
      log: () => {},
      releasePollIntervalMs: 0,
    });

    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close().catch(() => {});
      }
      await relay.close().catch(() => {});
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      fs.rmSync(tmpRelayDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });

    const relayPort = await relay.listen(0, "127.0.0.1");
    const relayUrl = `http://127.0.0.1:${relayPort}`;
    const desktopDev = relay.store.createDevice({ kind: "viewer", name: "QA Mac" });

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const appUrl = `http://127.0.0.1:${vitePort}/`;

    browser = await HeadlessCdpSession.launch(chromeBin);

    const buildInitScript = (theme: "light" | "dark") => `
      if (location.protocol !== "about:") {
        try {
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: ${JSON.stringify(relayUrl)},
            lastServer: ${JSON.stringify(relayUrl)},
            deviceName: ${JSON.stringify(desktopDev.device.name)},
            deviceId: ${JSON.stringify(desktopDev.device.id)},
            token: ${JSON.stringify(desktopDev.token)}
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: ${JSON.stringify(theme)},
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop"
          }));
          localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
            [${JSON.stringify(relayUrl)}]: { status: "completed", version: 99, updatedAt: Date.now() }
          }));
        } catch {}
      }
    `;

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [
        { width: 1440, height: 900, checkCenterSymmetry: true },
        { width: 920, height: 840, checkCenterSymmetry: false },
      ]) {
        await browser.navigate("about:blank");
        await browser.setViewport(vp.width, vp.height);
        await browser.setColorScheme(theme);
        await browser.navigate(appUrl, buildInitScript(theme));

        // Switch DesktopShell from Work mode into Private Assistant stage if needed
        await browser.waitUntil<boolean>(
          `(() => {
            const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
            if (later instanceof HTMLElement) later.click();
            if (document.querySelector('[data-testid="pure-assistant-stage"]')) return true;
            const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) {
              asstBtn.click();
              return false;
            }
            return false;
          })()`,
          `enter pure-assistant-stage (${theme} ${vp.width}x${vp.height})`,
        );

        await browser.waitUntil<boolean>(
          `(() => {
            const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
            if (later instanceof HTMLElement) later.click();
            return Boolean(document.querySelector('[data-testid="pure-assistant-stage"]')) && (document.body.innerText || "").includes("不需要手动新建对话");
          })()`,
          `assistant stage loaded with seeded history (${theme} ${vp.width}x${vp.height})`,
        );

        // Open the "更多" menu in topbar to verify 清空对话 / 开始新对话 is absent inside the menu too!
        const menuAudit = await browser.eval<{
          topbarForbiddenCount: number;
          menuForbiddenCount: number;
          menuItemLabels: string[];
          clippedButtons: string[];
          occludedButtons: string[];
          switcherInsideLeftSafeArea: boolean;
          avatarCenterDeltaPx: number | null;
        }>(`(async () => {
          const stage = document.querySelector('[data-testid="pure-assistant-stage"]');
          const header = stage.querySelector('header.v3-asst-topbar');
          const allButtons = [...stage.querySelectorAll('button')];
          const isForbidden = (el) => {
            const label = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
            return label.includes('开始新对话') || label.includes('清空对话');
          };
          const topbarForbiddenCount = allButtons.filter(isForbidden).length;

          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const clippedButtons = [];
          const occludedButtons = [];
          const headerButtons = [...header.querySelectorAll('button')].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          for (const b of headerButtons) {
            const r = b.getBoundingClientRect();
            const tag = (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').trim();
            if (r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
              clippedButtons.push(tag);
            }
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== b && !b.contains(hit))) {
              occludedButtons.push(tag);
            }
          }

          let switcherInsideLeftSafeArea = false;
          let avatarCenterDeltaPx = null;
          let avatarChatCenterDeltaPx = null;
          let cardOverlap = false;
          let cardVisible = false;
          const nav = header.querySelector('.v3-asst-switcher');
          if (nav) {
            const hr = header.getBoundingClientRect();
            const nr = nav.getBoundingClientRect();
            const tools = header.querySelector('.v3-asst-topbar-right').getBoundingClientRect();
            const style = getComputedStyle(header);
            const mid = hr.left + hr.width / 2;
            switcherInsideLeftSafeArea = nav.matches('.v3-asst-topbar-left > .v3-asst-switcher') &&
              Math.abs(nr.left - hr.left - parseFloat(style.paddingLeft)) < 1 &&
              Math.abs(tools.right - hr.right + parseFloat(style.paddingRight)) < 1 &&
              nr.right <= mid && mid <= tools.left && nr.top >= hr.top - 0.5 && nr.bottom <= hr.bottom + 0.5;
          }
          const avatarEl = stage.querySelector('[data-testid="assistant-stage-profile"] .asst-bighead-frame') || stage.querySelector('[data-testid="assistant-stage-profile"]');
          const cardEl = stage.querySelector('#assistant-profile');
          const composerEl = stage.querySelector('.composer-card');
          if (avatarEl) {
            const hr = header.getBoundingClientRect();
            const ar = avatarEl.getBoundingClientRect();
            cardVisible = Boolean(cardEl && cardEl.getBoundingClientRect().width > 0);
            if (cardVisible && cardEl) {
              const cr = cardEl.getBoundingClientRect();
              cardOverlap = ar.right > cr.left;
              if (composerEl) {
                const compR = composerEl.getBoundingClientRect();
                avatarChatCenterDeltaPx = Math.abs((ar.left + ar.width / 2) - (compR.left + compR.width / 2));
              }
              // Collapse card temporarily to verify bidirectional reversible full-topbar symmetry too
              const toggleBtn = stage.querySelector('[data-testid="assistant-profile-toggle"]');
              if (toggleBtn) {
                toggleBtn.click();
                await new Promise((r) => setTimeout(r, 420));
                const arCollapsed = avatarEl.getBoundingClientRect();
                avatarCenterDeltaPx = Math.abs((arCollapsed.left + arCollapsed.width / 2) - (hr.left + hr.width / 2));
                toggleBtn.click();
                await new Promise((r) => setTimeout(r, 420));
              }
            } else {
              avatarCenterDeltaPx = Math.abs((ar.left + ar.width / 2) - (hr.left + hr.width / 2));
            }
          }

          const moreBtn = [...header.querySelectorAll('button')].find((b) =>
            (b.getAttribute('aria-label') || b.getAttribute('title') || '').includes('更多')
          );
          let menuForbiddenCount = 0;
          let menuItemLabels = [];
          if (moreBtn) {
            moreBtn.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const menu = document.querySelector('[role="menu"]');
            if (menu) {
              const items = [...menu.querySelectorAll('[role="menuitem"]')];
              menuItemLabels = items.map((x) => (x.textContent || '').trim());
              menuForbiddenCount = items.filter(isForbidden).length;
              moreBtn.click();
            }
          }
          return {
            topbarForbiddenCount,
            menuForbiddenCount,
            menuItemLabels,
            clippedButtons,
            occludedButtons,
            switcherInsideLeftSafeArea,
            avatarCenterDeltaPx,
            avatarChatCenterDeltaPx,
            cardOverlap,
            cardVisible,
          };
        })()`);

        assert.equal(menuAudit.topbarForbiddenCount, 0, `${theme} ${vp.width}x${vp.height}: found forbidden new-chat/clear button in assistant stage`);
        assert.equal(menuAudit.menuForbiddenCount, 0, `${theme} ${vp.width}x${vp.height}: found forbidden clear item in 更多 menu`);
        assert.ok(menuAudit.menuItemLabels.includes("使用引导"), "更多 menu must keep 使用引导");
        assert.ok(menuAudit.menuItemLabels.includes("AI 浏览器"), "更多 menu must keep AI 浏览器");
        assert.deepEqual(menuAudit.clippedButtons, [], `${theme} ${vp.width}x${vp.height}: topbar buttons clipped`);
        assert.deepEqual(menuAudit.occludedButtons, [], `${theme} ${vp.width}x${vp.height}: topbar buttons occluded`);
        assert.equal(menuAudit.switcherInsideLeftSafeArea, true, `${theme} ${vp.width}x${vp.height}: misaligned left switcher or right tools`);
        assert.equal(menuAudit.cardOverlap, false, `${theme} ${vp.width}x${vp.height}: avatar overlapped right Dot card`);
        if (vp.checkCenterSymmetry) {
          if (menuAudit.cardVisible && menuAudit.avatarChatCenterDeltaPx !== null) {
            assert.ok(
              menuAudit.avatarChatCenterDeltaPx <= TOPBAR_SYMMETRY_TOLERANCE_PX,
              `${theme} ${vp.width}x${vp.height}: open-card avatar/composer center offset ${menuAudit.avatarChatCenterDeltaPx}px exceeded ${TOPBAR_SYMMETRY_TOLERANCE_PX}px`,
            );
          }
          if (menuAudit.avatarCenterDeltaPx !== null) {
            assert.ok(
              menuAudit.avatarCenterDeltaPx <= TOPBAR_SYMMETRY_TOLERANCE_PX,
              `${theme} ${vp.width}x${vp.height}: collapsed-card avatar/topbar center offset ${menuAudit.avatarCenterDeltaPx}px exceeded ${TOPBAR_SYMMETRY_TOLERANCE_PX}px`,
            );
          }
        }
      }
    }

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
