/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite (`v0.3.46` Track D):
 * - Empty-shell cloud vault silently self-heals. Populated vault waits for key sync;
 *   only a second, explicit confirmation may delete data.
 * - Exercise the real desktop phone at 1440/640/396 plus both legacy components
 *   (full & 396/640 side card), with hit-tests and text geometry in Light + Dark.
 * - Isolated `os.tmpdir()` Vite `cacheDir`, Chrome `userDataDir`, and Relay SQLite dir (cleaned in `finally`)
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
import {
  TeaHouseEngine,
  generateTeaVaultSyncKey,
  type TeaTransport,
  type TeaTransportRequestOptions,
} from "@herdr-pocket/protocol";
import { assistantStore } from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";
import {
  getOrCreateLocalTeaVaultSyncKey,
  resetAndInitTeaHouse,
  stopTeaHouse,
  teaHouseStore,
} from "../src/lib/teaHouse.ts";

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

function makeRelayHttpTransport(port: number, token: string): TeaTransport {
  return {
    async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
      if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
      return json;
    },
  };
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private navigation = 0;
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-init-cdp-"));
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
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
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
    // Two different viewer sessions visit the same URL. readyState alone can belong to the previous document.
    const visit = ++this.navigation;
    let scriptId: string | null = null;
    {
      const source = (initScript ?? "") + "\nwindow.__teaVisit = " + visit + ";";
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source })) as {
        identifier?: string;
      };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil(`window.__teaVisit === ${visit} && document.readyState === 'complete'`, "new viewer document loaded");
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
      `JSON.stringify({ href: location.href, text: (document.body?.innerText || "").slice(0, 500) })`,
    ).catch(() => "diag-failed");
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async screenshotTo(outPath: string): Promise<void> {
    const res = (await this.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, "base64"));
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    if (this.proc.exitCode === null) {
      const killP = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await killP;
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch { /* ignore */ }
  }
}

interface SelfCardBoxAudit {
  cardBottom: number;
  cardTop: number;
  subBottom: number;
  subTop: number;
  subScrollHeight: number;
  subClientHeight: number;
  nameScrollHeight: number;
  nameClientHeight: number;
  cardText: string;
}

async function dismissAnyFirstRunModal(browser: HeadlessCdpSession): Promise<void> {
  await browser.eval(`(() => {
    const btns = [...document.querySelectorAll("button")];
    const later = btns.find((b) => (b.textContent || "").trim() === "稍后再说");
    if (later instanceof HTMLElement) later.click();
  })()`);
  await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
}

async function openPhonePartners(browser: HeadlessCdpSession): Promise<void> {
  await dismissAnyFirstRunModal(browser);
  await browser.waitUntil<boolean>(
    `(() => {
      const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
      if (later instanceof HTMLElement) later.click();
      const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
      if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) { asstBtn.click(); return true; }
      return Boolean(document.querySelector('[data-testid="assistant-phone-ear"]'));
    })()`,
    "switch to Assistant stage",
  );
  await browser.waitUntil<boolean>(
    `(() => {
      const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
      if (later instanceof HTMLElement) later.click();
      const tab = document.querySelector('[data-testid="assistant-phone-ear"]');
      if (!tab?.getClientRects().length) return false;
      const rect = tab.getBoundingClientRect();
      return tab.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })()`,
    "phone ear available after first-run modals close",
  );
  assert.deepEqual(
    await browser.eval(`[document.querySelectorAll('[data-testid="assistant-threads-trigger"]').length, document.querySelectorAll('.v3-asst-switcher, [data-testid="assistant-teahouse-btn"]').length]`),
    [1, 0],
    "the enabled partner surface must not add a fourth desktop tab",
  );
  await clickPhoneControl(browser, "assistant-phone-ear");
  await browser.waitUntil(`document.querySelector('[data-testid="assistant-phone-shell"] [data-testid="assistant-phone-tab-messages"][aria-current="page"]') !== null`,
    "the phone opens in messages before a partner selection");
  await clickPhoneControl(browser, "assistant-phone-tab-partners");
  await browser.waitUntil(`document.querySelector('[data-testid="assistant-phone-shell"] [data-testid="assistant-phone-tab-partners"][aria-current="page"]') !== null`,
    "partners selected on the phone");
  await dismissAnyFirstRunModal(browser);
}

async function assertButtonUnoccluded(browser: HeadlessCdpSession, selector: string, label: string): Promise<void> {
  const hit = await browser.eval<{ ok: boolean; detail: string }>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!(el instanceof HTMLElement)) return { ok: false, detail: "missing" };
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return { ok: false, detail: "zero-rect" };
    if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) {
      return { ok: false, detail: "clipped:" + JSON.stringify(r) };
    }
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    const ok = Boolean(topEl && (topEl === el || el.contains(topEl)));
    return {
      ok,
      detail: ok ? "hit" : "occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null"),
    };
  })()`);
  assert.equal(hit.ok, true, `${label} (${selector}) failed unoccluded hit-test: ${hit.detail}`);
}

async function settleLayout(browser: HeadlessCdpSession, selector: string): Promise<void> {
  // Wait for the active route and its ancestors, not a fixed transition delay.
  await browser.eval(`(async () => {
    await document.fonts.ready;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let el = document.querySelector('${selector}'); el; el = el.parentElement) {
      await Promise.allSettled(el.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
    }
  })()`);
}

async function clickPhoneControl(browser: HeadlessCdpSession, id: string): Promise<void> {
  const selector = `[data-testid="${id}"]`;
  await browser.waitUntil<boolean>(
    `document.querySelector('${selector}:not(:disabled)')?.getClientRects().length`, `${id} available`,
  );
  await settleLayout(browser, selector);
  await assertButtonUnoccluded(browser, selector, id);
  const point = await browser.eval<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('${selector}').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

async function mountCompatibilitySurface(browser: HeadlessCdpSession): Promise<void> {
  await browser.eval(`import("/tea-compat.js").then(({ mount }) => { window.unmountCompat = mount(); })`);
  await browser.waitUntil(`Boolean(document.querySelector('[data-testid="tea-full-stage"]'))`, "legacy full stage mounted separately");
}

describe("P0 Track D: Tea Circle One-Click Init, Zero-Contradiction Locked States & Zero-Clip Box Model (Real Chrome + Real Relay)", () => {
  test("[P1-1] Desktop resetAndInitTeaHouse preserves localStorage & store vaultSyncKey when POST /v1/tea/identity/reset fails (404/500/network)", async () => {
    const origFetch = globalThis.fetch;
    const memStorage = new Map<string, string>();
    const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => { memStorage.set(k, v); },
        removeItem: (k: string) => { memStorage.delete(k); },
        clear: () => { memStorage.clear(); },
      },
    });

    const server = "https://legacy-relay-reset-fail.example.com";
    let failStatus: number | "network" = 404;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/tea/identity/reset") && init?.method === "POST") {
        if (failStatus === "network") throw new Error("offline");
        return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), {
          status: failStatus,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      stopTeaHouse();
      settingsStore.set({ server, deviceId: "desktop-preserve-key", deviceName: "测试 Mac" });
      assistantStore.set((prev) => ({
        ...prev,
        settings: { ...prev.settings, teaHouseEnabled: true },
      }));
      const originalKey = getOrCreateLocalTeaVaultSyncKey(server, false);
      teaHouseStore.set((prev) => ({ ...prev, vaultSyncKey: originalKey, vaultLocked: true }));

      for (const mode of [404, 500, "network"] as const) {
        failStatus = mode;
        await assert.rejects(() => resetAndInitTeaHouse());
        assert.equal(
          getOrCreateLocalTeaVaultSyncKey(server, false),
          originalKey,
          `localStorage vaultSyncKey must remain intact on ${mode}`,
        );
        assert.equal(
          teaHouseStore.get().vaultSyncKey,
          originalKey,
          `store vaultSyncKey must remain intact on ${mode}`,
        );
      }
    } finally {
      stopTeaHouse();
      assistantStore.set((prev) => ({
        ...prev,
        settings: { ...prev.settings, teaHouseEnabled: false },
      }));
      globalThis.fetch = origFetch;
      if (origLocalStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          writable: true,
          value: origLocalStorage,
        });
      }
    }
  });

  test("Empty-shell one-click init, populated confirm-reset, initialized single-welcome, and Light+Dark Full/640px/396px zero-clip audit", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let RelayCtor: typeof import("../../relay/src/server.ts").Relay;
    try {
      ({ Relay: RelayCtor } = await import("../../relay/src/server.ts"));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "ERR_MODULE_NOT_FOUND") {
        t.skip("Standalone apps/desktop CI runner without apps/relay workspace deps");
        return;
      }
      throw err;
    }

    const tmpRelayDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-tea-init-relay-"));
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-tea-init-vite-"));
    const relay = new RelayCtor({
      dbPath: path.join(tmpRelayDir, "relay.db"),
      adminToken: "admin-p0-tea-init",
      publicUrl: "https://pocket.example.com",
      log: () => {},
      releasePollIntervalMs: 0,
    });
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await relay.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      fs.rmSync(tmpRelayDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });

    const relayPort = await relay.listen(0, "127.0.0.1");
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    // Enable experimental Tea House setting on the Relay so desktop boots directly with Tea House ON
    const setupDev = relay.store.createDevice({ kind: "viewer", name: "我的 Mac 2" });
    const newDesktopDev = relay.store.createDevice({ kind: "viewer", name: "测试新 Mac" });
    const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });
    await fetch(`${relayUrl}/v1/assistant/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${setupDev.token}` },
      body: JSON.stringify({ teaHouseEnabled: true }),
    });
    await fetch(`${relayUrl}/v1/lifecycle/onboarding`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${setupDev.token}` },
      body: JSON.stringify({ status: "completed", lastStep: "ready" }),
    });

    // Seed Scenario 1: Empty-shell cloud vault from "我的 Mac 2" (0 peers, 0 rooms, 0 messages)
    const oldMacEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, setupDev.token),
      deviceId: setupDev.device.id,
      accountId: "default",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "我的 Mac 2",
    });
    await oldMacEngine.init();

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      // Production desktop now uses the phone. Keep testing the actual
      // compatibility components in an isolated host with the same live store;
      // do not synthesize a full-stage trigger or substitute mock data.
      plugins: [{
        name: "tea-compat-geometry",
        resolveId(id) { if (id === "/tea-compat.js") return id; },
        load(id) {
          if (id !== "/tea-compat.js") return;
          return `
            import { createElement as h, useState } from "react";
            import { createRoot } from "react-dom/client";
            import { ToastProvider } from "/src/components/PocketUI.tsx";
            import { TeaHouseFullStage, TeaHouseSideCardPanel } from "/src/components/TeaHouseSurface.tsx";
            import { teaHouseStore } from "/src/lib/teaHouse.ts";
            export function mount() {
              const host = document.createElement("dialog");
              host.style.cssText = "position:fixed;inset:0;margin:0;padding:0;border:none;width:100%;height:100%;max-width:none;max-height:none;display:flex;background:var(--page)";
              document.body.append(host);
              host.showModal();
              const root = createRoot(host);
              function View() {
                const [side, setSide] = useState(false);
                const wide = teaHouseStore.use(s => s.sideExpanded);
                if (!side) return h(TeaHouseFullStage, {onShrinkToSideCard: () => setSide(true)});
                return h("aside", {
                  "data-testid": "compat-side-host",
                  className: "v3-dot-card is-tea-side" + (wide ? " is-tea-wide" : ""),
                  style: {height:"100%", display:"flex", flexDirection:"column"},
                }, h(TeaHouseSideCardPanel, {onExpandFull: () => setSide(false)}));
              }
              root.render(h(ToastProvider, null, h(View)));
              return () => { root.unmount(); host.close(); host.remove(); };
            }
          `;
        },
      }],
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const appUrl = `http://127.0.0.1:${vitePort}/`;

    browser = await HeadlessCdpSession.launch(chromeBin);
    const captureDir = process.env.P0_TEA_SCREENSHOT_DIR || "";

    const buildSessionInitScript = (theme: "light" | "dark", devId: string, devName: string, token: string) => `
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
        server: ${JSON.stringify(relayUrl)},
        lastServer: ${JSON.stringify(relayUrl)},
        deviceName: ${JSON.stringify(devName)},
        deviceId: ${JSON.stringify(devId)},
        token: ${JSON.stringify(token)}
      }));
      localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
        theme: ${JSON.stringify(theme)},
        onboarding: "done",
        tutorialStatus: 2,
        h5LayoutMode: "desktop"
      }));
    `;

    // =========================================================================
    // SCENARIO 1: Empty-Shell Cloud Vault (Offline) -> Zero-Init Silent Self-Heal -> Invite Works!
    // =========================================================================
    await browser.setViewport(1440, 900);
    await browser.setColorScheme("light");
    await browser.navigate(
      appUrl,
      buildSessionInitScript("light", newDesktopDev.device.id, newDesktopDev.device.name, newDesktopDev.token),
    );
    await openPhonePartners(browser);

    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-welcome-empty"]')) && !document.querySelector('[data-testid="tea-sync-waiting-card"]')`,
      "empty-shell silently self-heals straight into ready welcome state without one-click init",
    );
    await dismissAnyFirstRunModal(browser);
    await settleLayout(browser, '[data-testid="tea-welcome-invite-btn"]');
    await assertButtonUnoccluded(browser, '[data-testid="tea-welcome-invite-btn"]', "welcome invite button");
    await assertButtonUnoccluded(browser, '[data-testid="phone-add-partner"]', "add partner button");

    if (captureDir) {
      await browser.screenshotTo(path.join(captureDir, "02-initialized-empty-light.png"));
    }

    const emptyReadyAudit = await browser.eval<{
      welcomePhraseCount: number;
      railHintText: string;
      hasWelcomeInviteBtn: boolean;
      hasAddPartnerBtn: boolean;
      hasRemovedOneClickText: boolean;
    }>(`(() => {
      const stage = document.querySelector('[data-testid="assistant-phone-partners"]');
      const text = stage.innerText || "";
      return {
        welcomePhraseCount: (text.match(/点一下「邀请好友」发个链接/g) || []).length,
        railHintText: stage.querySelector('[data-testid="tea-rail-empty-hint"]')?.textContent || "",
        hasWelcomeInviteBtn: Boolean(stage.querySelector('[data-testid="tea-welcome-invite-btn"]')),
        hasAddPartnerBtn: Boolean(stage.querySelector('[data-testid="phone-add-partner"]:not(:disabled)')),
        hasRemovedOneClickText: text.includes("一键初始化"),
      };
    })()`);
    assert.equal(emptyReadyAudit.welcomePhraseCount, 1, "Welcome guidance copy MUST appear strictly ONCE (never duplicated left+right)");
    assert.equal(emptyReadyAudit.hasRemovedOneClickText, false, "Must NEVER render removed 一键初始化 CTA");
    assert.ok(emptyReadyAudit.railHintText.includes("暂无好友会话"), `Expected concise left rail hint, got: ${emptyReadyAudit.railHintText}`);
    assert.equal(emptyReadyAudit.hasWelcomeInviteBtn, true);
    assert.equal(emptyReadyAudit.hasAddPartnerBtn, true);

    // Click 邀请好友 -> real invitation generated in the isolated Relay.
    await clickPhoneControl(browser, "tea-welcome-invite-btn");
    await browser.waitUntil<boolean>(
      `((document.querySelector('[data-testid="tea-invite-url-text"]')?.textContent || "").includes("#k="))`,
      "real invite link generated after automatic init",
    );
    await browser.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await browser.waitUntil<boolean>(
      `!document.querySelector('[data-testid="tea-invite-modal"]')`,
      "invite modal closed cleanly",
    );

    // =========================================================================
    // SCENARIO 2: Zero-Clip Self-Card Audit across Light + Dark & Full / 640px / 396px
    // =========================================================================
    // Both physical entry points lead to explicit invitations. Navigating into
    // the add page alone must never create one.
    await clickPhoneControl(browser, "phone-add-partner");
    await browser.waitUntil(`Boolean(document.querySelector('[data-testid="phone-new-invite"]'))`, "add-partner page");
    assert.equal(await browser.eval(`Boolean(document.querySelector('[data-testid="tea-invite-modal"]'))`), false);
    await clickPhoneControl(browser, "phone-new-invite");
    await browser.waitUntil(
      `document.querySelector('[data-testid="tea-invite-url-text"]')?.textContent.includes("#k=")`,
      "explicit add-partner action also creates a real invitation",
    );
    await browser.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await browser.waitUntil(`!document.querySelector('[data-testid="tea-invite-modal"]')`, "invitation closes");
    await clickPhoneControl(browser, "phone-partner-back");

    for (const theme of ["light", "dark"] as const) {
      await browser.setColorScheme(theme);
      await browser.eval(`import("/src/lib/store.ts").then(m => m.updateSettings({theme: ${JSON.stringify(theme)}}))`);
      await browser.waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${theme} applied to page and phone`);
      for (const width of [1440, 640, 396]) {
        await browser.setViewport(width, 900);
        const label = `${theme} ${width}px`;
        await browser.waitUntil(
          `Boolean(document.querySelector('[data-testid="assistant-phone-partners"] [data-testid="phone-self-card"]'))`,
          label + " self card visible",
        );
        await settleLayout(browser, '[data-testid="phone-self-card"]');
        for (const id of ["phone-self-card", "phone-add-partner", "tea-welcome-invite-btn", "assistant-phone-collapse-btn"]) {
          await assertButtonUnoccluded(browser, `[data-testid="${id}"]`, label);
        }
        const clipping = await browser.eval<string[]>(`(() => {
          const card = document.querySelector('[data-testid="phone-self-card"]');
          const r = card.getBoundingClientRect();
          const problems = [];
          for (const selector of [".ap-line-copy strong", ".ap-line-copy small"]) {
            const line = card.querySelector(selector);
            const b = line.getBoundingClientRect();
            if (!line.innerText.trim() || !line.clientHeight || !line.clientWidth ||
                line.scrollHeight > line.clientHeight + 1 || line.scrollWidth > line.clientWidth + 1 ||
                b.top < r.top || b.bottom > r.bottom - 2 || b.left < r.left || b.right > r.right) {
              problems.push(selector + ": " + JSON.stringify({bounds:b, card:r, text:line.innerText}));
            }
          }
          return problems;
        })()`);
        assert.deepEqual(clipping, [], label + " real self-card name and subtitle fit");
        if (captureDir) await browser.screenshotTo(path.join(captureDir, `phone-${width}-${theme}.png`));
      }
    }
    await browser.setViewport(1440, 900);
    await clickPhoneControl(browser, "assistant-phone-collapse-btn");
    await browser.waitUntil(`!document.querySelector('[data-testid="assistant-phone-shell"]')`, "phone dismissed");
    assert.equal(await browser.eval(`import("/src/lib/uiStateSync.ts").then(m =>
      m.syncedUiStateStore.get().state.lastFocus?.assistantSection)`), "chat",
      "closing the phone must not leave a partner focus for the next viewer to restore");

    // Preserve the full/side compatibility coverage independently of the desktop phone.
    for (const theme of ["light", "dark"] as const) {
      await mountCompatibilitySurface(browser);
      await browser.setViewport(1440, 900);
      await browser.setColorScheme(theme);
      await browser.eval(`import("/src/lib/store.ts").then(m => m.updateSettings({theme: ${JSON.stringify(theme)}}))`);
      await browser.waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${theme} applied to page and phone`);
      await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      // Full-stage .tea-self-card box audit
      const fullBox = await browser.eval<SelfCardBoxAudit>(`(() => {
        const card = document.querySelector('[data-testid="tea-self-card"]');
        const name = document.querySelector('[data-testid="tea-self-name"]');
        const sub = document.querySelector('[data-testid="tea-self-specialty-line"]');
        const cr = card.getBoundingClientRect();
        const sr = sub.getBoundingClientRect();
        return {
          cardTop: Math.round(cr.top),
          cardBottom: Math.round(cr.bottom),
          subTop: Math.round(sr.top),
          subBottom: Math.round(sr.bottom),
          subScrollHeight: sub.scrollHeight,
          subClientHeight: sub.clientHeight,
          nameScrollHeight: name.scrollHeight,
          nameClientHeight: name.clientHeight,
          cardText: card.innerText || "",
        };
      })()`);
      assert.ok(
        fullBox.subScrollHeight <= fullBox.subClientHeight + 1,
        `[${theme}][full] .tea-self-card subtitle clipped vertically: scrollHeight=${fullBox.subScrollHeight} > clientHeight=${fullBox.subClientHeight}`,
      );
      assert.ok(
        fullBox.nameScrollHeight <= fullBox.nameClientHeight + 1,
        `[${theme}][full] .tea-self-card name clipped vertically: scrollHeight=${fullBox.nameScrollHeight} > clientHeight=${fullBox.nameClientHeight}`,
      );
      assert.ok(
        fullBox.subBottom <= fullBox.cardBottom - 2 && fullBox.subTop >= fullBox.cardTop,
        `[${theme}][full] subtitle rect [${fullBox.subTop}, ${fullBox.subBottom}] outside card [${fullBox.cardTop}, ${fullBox.cardBottom}]`,
      );

      // Shrink to side card (396px) -> audit .tea-self-bar zero clip
      await clickPhoneControl(browser, "tea-shrink-to-sidecard-btn");
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="tea-side-panel"]'))`,
        `[${theme}] side panel visible at 396px`,
      );
      await settleLayout(browser, '[data-testid="compat-side-host"]');

      for (const sideMode of ["396px", "640px"] as const) {
        if (sideMode === "640px") {
          await clickPhoneControl(browser, "tea-side-toggle-wide-btn");
          await browser.waitUntil<boolean>(
            `Boolean(document.querySelector('[data-testid="compat-side-host"].is-tea-wide'))`,
            `[${theme}] side panel expanded to 640px`,
          );
          await settleLayout(browser, '[data-testid="compat-side-host"]');
        }
        const sideBox = await browser.eval<SelfCardBoxAudit>(`(() => {
          const bar = document.querySelector('[data-testid="tea-type-card-account"]');
          const name = document.querySelector('[data-testid="tea-account-display-name"]');
          const sub = document.querySelector('[data-testid="tea-account-status-text"]');
          const cr = bar.getBoundingClientRect();
          const sr = sub.getBoundingClientRect();
          return {
            cardTop: Math.round(cr.top),
            cardBottom: Math.round(cr.bottom),
            subTop: Math.round(sr.top),
            subBottom: Math.round(sr.bottom),
            subScrollHeight: sub.scrollHeight,
            subClientHeight: sub.clientHeight,
            nameScrollHeight: name.scrollHeight,
            nameClientHeight: name.clientHeight,
            cardText: bar.innerText || "",
          };
        })()`);
        assert.ok(
          sideBox.subScrollHeight <= sideBox.subClientHeight + 1,
          `[${theme}][${sideMode}] .tea-self-bar status clipped: scrollHeight=${sideBox.subScrollHeight} > clientHeight=${sideBox.subClientHeight}`,
        );
        assert.ok(
          sideBox.nameScrollHeight <= sideBox.nameClientHeight + 1,
          `[${theme}][${sideMode}] .tea-self-bar name clipped: scrollHeight=${sideBox.nameScrollHeight} > clientHeight=${sideBox.nameClientHeight}`,
        );
        assert.ok(
          sideBox.subBottom <= sideBox.cardBottom - 2 && sideBox.subTop >= sideBox.cardTop,
          `[${theme}][${sideMode}] status rect [${sideBox.subTop}, ${sideBox.subBottom}] outside bar [${sideBox.cardTop}, ${sideBox.cardBottom}]`,
        );
      }

      // Close the compatibility fixture between themes.
      await clickPhoneControl(browser, "tea-side-toggle-wide-btn");
      await browser.eval(`window.unmountCompat()`);
    }

    // =========================================================================
    // SCENARIO 3: Populated vaultLocked (real friends + group + messages) -> Dual Choice + Mandatory Confirm Reset
    // =========================================================================
    // Reset Relay back to "我的 Mac 2" with real social data (1 peer, 1 group, 2 messages)
    await fetch(`${relayUrl}/v1/tea/identity/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${setupDev.token}` },
      body: JSON.stringify({ confirmReset: true }),
    });
    const oldMacRich = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, setupDev.token),
      deviceId: setupDev.device.id,
      accountId: "default",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "我的 Mac 2",
    });
    const bobEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, bobDev.token),
      deviceId: bobDev.device.id,
      accountId: "bob",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "Bob",
    });
    const [, bobId] = await Promise.all([oldMacRich.init(), bobEngine.init()]);
    const dmInv = await oldMacRich.createInvite("dm");
    const dmRes = await bobEngine.acceptInvite(dmInv.url);
    await oldMacRich.syncAll();
    await oldMacRich.sendMessage(dmRes.room.id, "真实好友私聊消息");
    const grp = await oldMacRich.createGroup("真实茶话群", [bobId.identityId]);
    await oldMacRich.sendMessage(grp.id, "真实群聊消息");

    const thirdDesktopDev = relay.store.createDevice({ kind: "viewer", name: "第三台新 Mac" });
    await browser.setViewport(1440, 900);
    await browser.setColorScheme("dark");
    await browser.navigate(
      appUrl,
      buildSessionInitScript("dark", thirdDesktopDev.device.id, thirdDesktopDev.device.name, thirdDesktopDev.token),
    );
    await openPhonePartners(browser);

    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-sync-waiting-card"][data-sync-mode="has-data"]'))`,
      "has-data calm sync waiting card visible",
    );
    await dismissAnyFirstRunModal(browser);
    await settleLayout(browser, '[data-testid="tea-sync-waiting-card"]');
    assert.equal(await browser.eval(`[...document.querySelectorAll(".toast-item.error")].some(el => el.innerText.includes("同步加密钥匙"))`),
      false, "expected automatic key sync is not an error");
    await assertButtonUnoccluded(browser, '[data-testid="tea-open-sync-settings-btn"]', "sync & security settings button");
    await assertButtonUnoccluded(browser, '[data-testid="assistant-phone-collapse-btn"]', "collapse phone button");

    if (captureDir) {
      await browser.screenshotTo(path.join(captureDir, "03-populated-locked-dark.png"));
    }

    const richAudit = await browser.eval<{
      cardText: string;
      hasSettingsBtn: boolean;
      hasOneClickBtn: boolean;
      fakeInviteCount: number;
    }>(`(() => {
      const stage = document.querySelector('[data-testid="assistant-phone-shell"]');
      const card = stage.querySelector('[data-testid="tea-sync-waiting-card"]');
      const buttons = [...stage.querySelectorAll("button")];
      return {
        cardText: card?.innerText || "",
        hasSettingsBtn: Boolean(stage.querySelector('[data-testid="tea-open-sync-settings-btn"]')),
        hasOneClickBtn: Boolean(stage.querySelector('[data-testid="tea-one-click-init-btn"]')) || (stage.innerText || "").includes("一键初始化"),
        fakeInviteCount: buttons.filter((b) => (b.textContent || "").includes("邀请好友")).length,
      };
    })()`);
    assert.ok(richAudit.cardText.includes("正在自动同步加密钥匙…"), `Expected calm waiting title: ${richAudit.cardText}`);
    assert.ok(richAudit.cardText.includes("我的 Mac 2"), `Expected origin device in summary: ${richAudit.cardText}`);
    assert.ok(richAudit.cardText.includes("1 位好友"), `Expected peer count in summary: ${richAudit.cardText}`);
    assert.ok(richAudit.cardText.includes("1 个群聊"), `Expected group count in summary: ${richAudit.cardText}`);
    assert.equal(richAudit.hasSettingsBtn, true);
    assert.equal(richAudit.hasOneClickBtn, false, "Populated vault MUST NOT show removed 一键初始化");
    assert.equal(richAudit.fakeInviteCount, 0, "Populated locked state must render ZERO 邀请好友 buttons");

    // Open secondary 同步与安全设置 modal -> click tucked dangerous reset -> MUST open confirmation modal without wiping Relay data!
    await clickPhoneControl(browser, "tea-open-sync-settings-btn");
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-modal-reset-trigger-btn"]'))`,
      "secondary sync & security settings modal visible",
    );
    await clickPhoneControl(browser, "tea-modal-reset-trigger-btn");
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-reset-confirm-modal"]'))`,
      "destructive reset confirmation modal visible",
    );
    const beforeConfirmVault = relay.tea.getVault(thirdDesktopDev.device.id, "default");
    assert.equal(beforeConfirmVault.hasSocialData, true, "Data MUST NOT be wiped before explicit confirmation");

    // Click 确认清空并重新初始化 -> wipes and initializes cleanly!
    await clickPhoneControl(browser, "tea-reset-confirm-submit-btn");
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-welcome-empty"]')) && !document.querySelector('[data-testid="tea-reset-confirm-modal"]')`,
      "confirmed reset completes and transitions to ready welcome state",
    );
    const afterConfirmVault = relay.tea.getVault(thirdDesktopDev.device.id, "default");
    assert.equal(afterConfirmVault.hasSocialData, false);
    assert.deepEqual(afterConfirmVault.boundDeviceNames, ["第三台新 Mac"]);

    // =========================================================================
    // SCENARIO 4 [P1-2]: 640px Wide Split Side Card -> transitions to vaultLocked -> MUST collapse to single-col (0 empty 403px void, 0 dead tabs, visible Back/Close)
    // =========================================================================
    await mountCompatibilitySurface(browser);
    await clickPhoneControl(browser, "tea-shrink-to-sidecard-btn");
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-side-panel"]'))`,
      "shrunk to side card before wide-split lock transition",
    );
    await clickPhoneControl(browser, "tea-side-toggle-wide-btn");
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="compat-side-host"].is-tea-wide'))`,
      "side card expanded to 640px wide split while unlocked",
    );
    await settleLayout(browser, '[data-testid="compat-side-host"]');
    const wideBeforeLock = await browser.eval<number>(
      `Math.round(document.querySelector('[data-testid="compat-side-host"]').getBoundingClientRect().width)`,
    );
    assert.ok(wideBeforeLock >= 560, `Expected 640px wide split before lock, got ${wideBeforeLock}px`);

    // Another device resets & uploads a fresh vault with a different sync key -> open 640px side card receives identity_reset + vault_updated -> transitions live into vaultLocked!
    await fetch(`${relayUrl}/v1/tea/identity/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${setupDev.token}` },
      body: JSON.stringify({ confirmReset: true }),
    });
    const fourthEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, setupDev.token),
      deviceId: setupDev.device.id,
      accountId: "default",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "我的 Mac 2",
    });
    await fourthEngine.init();
    // A fresh empty vault may legitimately self-heal when the compatibility
    // surface is remounted. Give it a real offline peer before opening full view.
    const pendingInvite = await fourthEngine.createInvite("dm");
    await bobEngine.acceptInvite(pendingInvite.url);
    assert.equal(relay.tea.getVault(thirdDesktopDev.device.id, "default").hasSocialData, true);

    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-side-sync-waiting-card"]'))`,
      "640px side card transitioned live into calm sync waiting card",
    );
    await settleLayout(browser, '[data-testid="compat-side-host"]');

    const lockedSideAudit = await browser.eval<{
      cardWidth: number;
      hasWideCardClass: boolean;
      hasWidePanelClass: boolean;
      deadTabCount: number;
      initCardWidth: number;
      panelWidth: number;
      hasExpandFullBtn: boolean;
    }>(`(() => {
      const card = document.querySelector('[data-testid="compat-side-host"]');
      const panel = document.querySelector('[data-testid="tea-side-panel"]');
      const initCard = document.querySelector('[data-testid="tea-side-sync-waiting-card"]');
      return {
        cardWidth: Math.round(card.getBoundingClientRect().width),
        hasWideCardClass: card.classList.contains("is-tea-wide"),
        hasWidePanelClass: panel.classList.contains("is-wide"),
        deadTabCount: panel.querySelectorAll('[data-testid^="tea-comp-tab-"]').length,
        initCardWidth: Math.round(initCard.getBoundingClientRect().width),
        panelWidth: Math.round(panel.getBoundingClientRect().width),
        hasExpandFullBtn: Boolean(panel.querySelector('[data-testid="tea-side-open-full-btn"]')),
      };
    })()`);

    assert.equal(lockedSideAudit.hasWideCardClass, false, "Locked side card MUST exit .is-tea-wide (zero 403px right void)");
    assert.equal(lockedSideAudit.hasWidePanelClass, false, "Locked side panel MUST exit .is-wide");
    assert.ok(
      lockedSideAudit.cardWidth <= 424,
      `Locked side card must collapse to ~396px single column, got ${lockedSideAudit.cardWidth}px`,
    );
    assert.equal(lockedSideAudit.deadTabCount, 0, "Locked side card MUST hide dead 消息/好友/名片 tabs");
    assert.ok(
      lockedSideAudit.initCardWidth >= lockedSideAudit.panelWidth * 0.85,
      `Locked init card (${lockedSideAudit.initCardWidth}px) must fill side panel (${lockedSideAudit.panelWidth}px) cleanly without empty right void`,
    );
    assert.equal(lockedSideAudit.hasExpandFullBtn, true, "Expand-full button must stay visible");
    await assertButtonUnoccluded(browser, '[data-testid="tea-side-open-full-btn"]', "locked side expand-full button");

    await clickPhoneControl(browser, "tea-side-open-full-btn");
    await browser.waitUntil(`Boolean(document.querySelector('[data-testid="tea-full-stage"]'))`, "compatibility expands to full view");
    await browser.eval(`window.unmountCompat()`);
    await browser.waitUntil(
      `Boolean(document.querySelector('[data-testid="assistant-phone-shell"] [data-testid="tea-sync-waiting-card"]'))`,
      "live reset locked the real phone as well",
    );
    for (const id of ["phone-partner-back", "assistant-phone-collapse-btn", "tea-open-sync-settings-btn"]) {
      await assertButtonUnoccluded(browser, `[data-testid="${id}"]`, "locked phone navigation");
    }
    for (const id of ["assistant-phone-partners", "phone-add-partner", "phone-new-group", "phone-new-invite", "phone-self-card"]) {
      assert.equal(await browser.eval(`Boolean(document.querySelector('[data-testid="${id}"]'))`), false, `locked phone hides ${id}`);
    }
    await clickPhoneControl(browser, "phone-partner-back");
    await browser.waitUntil(`Boolean(document.querySelector('[data-testid="assistant-phone-tab-messages"][aria-current="page"]'))`, "locked back returns to messages");
    await clickPhoneControl(browser, "assistant-phone-tab-partners");
    await browser.waitUntil(`Boolean(document.querySelector('[data-testid="tea-sync-waiting-card"]'))`, "locked partners still protected");
    await clickPhoneControl(browser, "assistant-phone-collapse-btn");
    await browser.waitUntil(`!document.querySelector('[data-testid="assistant-phone-shell"]')`, "locked phone dismissed");
    assert.equal(relay.tea.getVault(thirdDesktopDev.device.id, "default").hasSocialData, true);

    assert.deepEqual(browser.pageErrors, [], `Zero page errors allowed: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `Zero console errors allowed: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
