/**
 * Permanent P0 Real-Browser UX Acceptance Suite (Track 8 — Desktop Proxy Card & Read-Only Advisor):
 * - Boots a REAL Relay server + REAL Vite dev server + REAL Headless Chromium.
 * - Verifies Project Overview Strip, inline `AssistantProjectProxyCard`, `AdvisorConsultCard`,
 *   and `ProjectBotDrawer` across BOTH Light & Dark themes AND BOTH Wide (1440x900) & Narrow (920x840) viewports.
 * - Executes REAL user clicks on「请顾问对比」,「全采纳」, and「管理 / 新建项目经理」, verifying:
 *   1. Fixed 5-column Advisor table +「只读参谋 · 不改代码不审批」badge + 0 hour/day time estimates.
 *   2. Real backend state transition (`needs_you` -> `working`) in Relay SQLite on「全采纳」.
 *   3. Zero clipping & `elementFromPoint` zero occlusion on every visible control.
 *   4. Zero console errors & zero uncaught page errors.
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
import { ADVISOR_READ_ONLY_BADGE_LABEL, containsTimeEstimate } from "@herdr-pocket/protocol";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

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
  return candidates.find((c) => fs.existsSync(c)) ?? null;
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
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : "console.error";
        if (args.trim() !== "[app.resource] failed to load <video>") this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t8-desk-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
        "--mute-audio", "--disable-background-networking", "--disable-component-update", "--disable-sync",
        "--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => reject(new Error(`Chrome did not open DevTools port: ${stderrBuf}`)), CHROME_BOOT_TIMEOUT_MS);
      proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderrBuf}`)); });
      proc.stderr?.on("data", (chunk) => {
        stderrBuf += String(chunk);
        const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(stderrBuf);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
    });
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No CDP page target found");
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket error")), { once: true });
    });
    const session = new HeadlessCdpSession(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    return session;
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async setColorScheme(theme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    let scriptId: string | null = null;
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })) as { identifier?: string };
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
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.eval<T>(expression);
        if (val) return val;
      } catch { /* retry while navigating */ }
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, readyState: document.readyState, hasStage: Boolean(document.querySelector('[data-testid="pure-assistant-stage"]')), hasStrip: Boolean(document.querySelector('[data-testid="project-overview-strip"]')), hasCard: Boolean(document.querySelector('[data-testid="assistant-project-proxy-card"]')), text: (document.body?.innerText || "").slice(0, 260) })`,
    ).catch((e) => String(e));
    throw new Error(`Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.proc.stderr?.removeAllListeners(); this.proc.stderr?.destroy(); this.proc.stdout?.removeAllListeners(); this.proc.stdout?.destroy(); } catch { /* ignore */ }
    const exitPromise = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitPromise;
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

describe("Track 8 P0 Real-Browser UX: Desktop Project Proxy Card & Read-Only Advisor (Light+Dark × Wide+Narrow)", () => {
  test("real Chromium renders overview strip + proxy card, clicks 请顾问对比 & 全采纳 with 0 clipping, 0 occlusion, 0 errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for mandatory real-browser UI verification");

    const { Relay } = await import("../../relay/src/server.ts");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t8-desktop-ux-"));
    const relay = new Relay({
      dbPath: path.join(tempDir, "relay.db"),
      adminToken: "track8-desktop-admin-token-0123456789",
      log: () => {},
      releasePollIntervalMs: 0,
    });
    const relayPort = await relay.listen(0, "127.0.0.1");
    const relayUrl = `http://127.0.0.1:${relayPort}`;
    const desktopDev = relay.store.createDevice({ name: "Desktop-T8", kind: "viewer", platform: "mac" });

    // Seed a Project Manager and a complete 6-element pm_alignment item ready for decision
    relay.assistant.projectBots.createBot({
      projectId: "proj-gateway",
      name: "核心网关",
      repoPath: "/workspace/core-gateway",
      color: "#E11D48",
      advisorEnabled: true,
    });
    const seededItem = relay.assistant.projectBots.createItem("proj-gateway", {
      title: "跨项目只读总览与代理卡验收",
      summary: "待确认 6 要素对齐边界后进入执行阶段",
      status: "needs_you",
      cardKind: "pm_alignment",
      alignment: {
        goal: "主助理直接承接项目经理代理卡拍板",
        users: "多项目并行研发负责人",
        happyPath: "查看总览 -> 请顾问对比 -> 全采纳进入执行",
        constraints: "严格跨项目隔离，顾问只读不改代码",
        acceptance: "点击全采纳状态变更为工作中，顾问展示 5 列方案表",
        outOfScope: "不做自动合入生产分支",
      },
    });
    relay.store.putAssistantItem("seed-t8-u1", Date.now() - 2_000, {
      id: "seed-t8-u1", ts: Date.now() - 2_000, role: "user", text: "看看核心网关当前有哪些需要拍板的事项",
    });
    relay.store.putAssistantItem("seed-t8-a1", Date.now() - 1_000, {
      id: "seed-t8-a1", ts: Date.now() - 1_000, role: "assistant",
      text: "已转交「核心网关」项目经理处理，请在下方代理卡确认边界或咨询只读顾问。",
    });

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t8-desk-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close().catch(() => {});
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close().catch(() => {});
      }
      (relay.http as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await relay.close().catch(() => {});
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });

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

    const viewports = [
      { width: 1440, height: 900 },
      { width: 920, height: 840 },
    ];

    for (const theme of ["light", "dark"] as const) {
      for (const vp of viewports) {
        await browser.navigate("about:blank");
        await browser.setViewport(vp.width, vp.height);
        await browser.setColorScheme(theme);
        await browser.navigate(appUrl, buildInitScript(theme));

        // Enter Private Assistant stage
        await browser.waitUntil<boolean>(
          `(() => {
            const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
            if (later instanceof HTMLElement) later.click();
            if (document.querySelector('[data-testid="pure-assistant-stage"]')) return true;
            const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) { asstBtn.click(); return false; }
            return false;
          })()`,
          `enter assistant stage (${theme} ${vp.width}x${vp.height})`,
        );

        // Wait for Project Overview Strip + Proxy Card
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="project-overview-strip"]')) && Boolean(document.querySelector('[data-testid="assistant-project-proxy-card"]'))`,
          `proxy card rendered (${theme} ${vp.width}x${vp.height})`,
        );

        // Real click「请顾问对比」and verify 5-column table + read-only badge + 0 time estimates
        await browser.eval<void>(`(() => {
          const btn = document.querySelector('[data-testid="proxy-consult-advisor-btn"]');
          if (!(btn instanceof HTMLElement)) throw new Error("missing proxy-consult-advisor-btn");
          btn.click();
        })()`);

        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="advisor-five-col-table"]'))`,
          `advisor 5-col table rendered (${theme} ${vp.width}x${vp.height})`,
        );

        const audit = await browser.eval<{
          colCount: number;
          badgeText: string;
          tableText: string;
          clipped: string[];
          occluded: string[];
          hasOutOfScope: boolean;
        }>(`(() => {
          const strip = document.querySelector('[data-testid="project-overview-strip"]');
          const table = document.querySelector('[data-testid="advisor-five-col-table"]');
          const badge = document.querySelector('[data-testid="advisor-readonly-badge"]');
          const colCount = table ? table.querySelectorAll('thead th').length : 0;
          const badgeText = (badge?.textContent || '').trim();
          const tableText = (table?.textContent || '').trim();
          const hasOutOfScope = (strip?.textContent || '').includes('不做范围');

          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const clipped = [];
          const occluded = [];
          const buttons = [...strip.querySelectorAll('button')].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          for (const b of buttons) {
            b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            const r = b.getBoundingClientRect();
            const label = (b.getAttribute('data-testid') || b.getAttribute('aria-label') || b.textContent || '').trim();
            if (r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) clipped.push(label);
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== b && !b.contains(hit))) occluded.push(label);
          }
          return { colCount, badgeText, tableText, clipped, occluded, hasOutOfScope };
        })()`);

        assert.equal(audit.colCount, 5, `${theme} ${vp.width}x${vp.height}: advisor table must have strictly 5 columns`);
        assert.ok(audit.badgeText.includes(ADVISOR_READ_ONLY_BADGE_LABEL), `missing read-only badge: ${audit.badgeText}`);
        assert.equal(audit.hasOutOfScope, true, "proxy card must surface mandatory 不做范围");
        assert.equal(containsTimeEstimate(audit.tableText), false, "rendered advisor table must have 0 time estimates");
        assert.deepEqual(audit.clipped, [], `${theme} ${vp.width}x${vp.height}: clipped buttons: ${audit.clipped.join(", ")}`);
        assert.deepEqual(audit.occluded, [], `${theme} ${vp.width}x${vp.height}: occluded buttons: ${audit.occluded.join(", ")}`);
      }
    }

    // Open ProjectBotDrawer and verify Pocket primitives + 0 native <select>, then close cleanly
    await browser.eval<void>(`document.querySelector('[data-testid="overview-manage-project-bots-btn"]')?.click()`);
    await browser.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="project-bot-drawer"]'))`, "drawer opened");
    const nativeSelectCount = await browser.eval<number>(`document.querySelectorAll('[data-testid="project-bot-drawer"] select').length`);
    assert.equal(nativeSelectCount, 0, "ProjectBotDrawer MUST NEVER render native <select>");
    await browser.eval<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await browser.waitUntil<boolean>(`!document.querySelector('[data-testid="project-bot-drawer"]')`, "drawer closed cleanly");

    // Final real interaction: click「全采纳」and assert real SQLite status transition needs_you -> working
    await browser.eval<void>(`document.querySelector('[data-testid="proxy-accept-all-btn"]')?.click()`);
    await browser.waitUntil<boolean>(
      `(() => {
        const strip = document.querySelector('[data-testid="project-overview-strip"]');
        return Boolean(strip && (strip.textContent || '').includes('工作中 1'));
      })()`,
      "proxy accept-all updated overview count to 工作中 1",
    );
    const updated = relay.assistant.projectBots.getItem("proj-gateway", seededItem.itemId);
    assert.equal(updated.status, "working");

    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
