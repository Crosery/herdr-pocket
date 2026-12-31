/**
 * Permanent P0 Real-Browser UI/UX Acceptance Suite (`v0.3.46-beta.15`):
 * Real Vite + Headless Chrome (Light + Dark) + Real Relay verifying:
 * 1. Online primary device -> fresh Desktop Chrome opens Partner tab -> automatic X25519 grant
 *    unlocks the contact list seamlessly (0 "一键初始化" button, 0 lock screen, 0 clicks!)
 * 2. Offline populated state (`hasSocialData === true`) -> shows calm "正在自动同步加密钥匙…"
 *    card (0 "一键初始化" button, 0 clip, 0 occlusion in BOTH Light & Dark) -> primary device
 *    wakes up & fulfills pending X25519 grant -> Chrome AUTOMATICALLY unlocks contacts without user action, then opens verified chat on request.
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
  type ServerFrame,
  type TeaIncomingServerFrame,
  type TeaTransport,
  type TeaTransportRequestOptions,
} from "@herdr-pocket/protocol";
import { assistantStore } from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";
import { ensureTeaHouseStarted, stopTeaHouse, teaHouseStore } from "../src/lib/teaHouse.ts";
import { hydrateDesktopTeaVaultSyncKey } from "../src/lib/teaNativeKeys.ts";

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
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
      if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
      return json;
    },
  };
}

async function connectGranterWs(
  NodeWebSocketCtor: new (url: string, opts?: Record<string, unknown>) => {
    readyState: number;
    on: (ev: string, cb: (data: unknown) => void) => void;
    once: (ev: string, cb: (arg?: unknown) => void) => void;
    close: () => void;
  },
  port: number,
  token: string,
  engine: TeaHouseEngine,
): Promise<{ close: () => Promise<void> }> {
  const ws = new NodeWebSocketCtor(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
  ws.on("message", (raw) => {
    try {
      const frame = JSON.parse(String(raw)) as ServerFrame;
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        void engine.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
      }
    } catch { /* ignore */ }
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS connect timeout")), 5_000);
    ws.once("open", () => { clearTimeout(t); resolve(); });
    ws.once("error", (err) => { clearTimeout(t); reject(err instanceof Error ? err : new Error(String(err))); });
  });
  return {
    close: async () => {
      if (ws.readyState === 3) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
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
        id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string };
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
        if (args.trim() !== "[app.resource] failed to load <video>") this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-zero-init-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
        "--no-default-browser-check", "--mute-audio", "--disable-background-networking",
        "--disable-component-update", "--disable-sync", "--disable-extensions",
        "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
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
        const timer = setTimeout(() => finish(new Error(`Chrome DevTools port timeout: ${stderr.slice(0, 300)}`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const p = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(p)) return;
          const parsed = Number(fs.readFileSync(p, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
            type?: string; webSocketDebuggerUrl?: string;
          }>;
          pageWs = (targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0])?.webSocketDebuggerUrl;
          if (pageWs) break;
        } catch { /* retry */ }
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
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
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
      if (scriptId) await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
    }
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(`JSON.stringify({ text: (document.body?.innerText || "").slice(0, 500) })`).catch(() => "");
    throw new Error(`Timeout waiting for ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    if (this.proc.exitCode === null) { try { this.proc.kill("SIGKILL"); } catch { /* ignore */ } }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }); } catch { /* ignore */ }
  }
}

async function openPartnerStage(browser: HeadlessCdpSession): Promise<void> {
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
}

async function assertUnoccludedInViewport(browser: HeadlessCdpSession, selector: string, label: string): Promise<void> {
  const res = await browser.eval<{ ok: boolean; detail: string }>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!(el instanceof HTMLElement)) return { ok: false, detail: "missing" };
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return { ok: false, detail: "zero-rect" };
    if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) {
      return { ok: false, detail: "clipped:" + JSON.stringify(r) };
    }
    const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const ok = Boolean(topEl && (topEl === el || el.contains(topEl)));
    return { ok, detail: ok ? "ok" : "occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null") };
  })()`);
  assert.equal(res.ok, true, `${label} (${selector}) failed viewport/occlusion check: ${res.detail}`);
}

async function clickPhoneControl(browser: HeadlessCdpSession, id: string): Promise<void> {
  const selector = `[data-testid="${id}"]`;
  await browser.waitUntil<boolean>(
    `document.querySelector('${selector}:not(:disabled)')?.getClientRects().length`, `${id} available`,
  );
  // Route transitions can move the target during a real pointer press. Wait for
  // just its own finite animations and ancestors, never a guessed sleep.
  await browser.eval(`(async () => {
    await document.fonts.ready;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let el = document.querySelector('${selector}'); el; el = el.parentElement) {
      await Promise.allSettled(el.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
    }
  })()`);
  await assertUnoccludedInViewport(browser, selector, id);
  const point = await browser.eval<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('${selector}').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

async function assertAutoGrantedChat(browser: HeadlessCdpSession, msg: string): Promise<void> {
  // The grant itself must not require a click. The phone no longer selects a
  // conversation without consent: explicitly navigate once contacts are ready.
  await browser.waitUntil<boolean>(
    `!document.querySelector('[data-testid="tea-sync-waiting-card"]') &&
      document.querySelector('[data-testid="assistant-phone-partners"] [data-testid="phone-contact-row"]')?.innerText.includes("Bob")`,
    "X25519 auto-grant unlocks the real contact list without manual intervention",
  );
  assert.equal(await browser.eval(`document.querySelector('[data-testid="assistant-phone-shell"]').innerText.includes("一键初始化")`), false);
  assert.equal(await browser.eval(`Boolean(document.querySelector('[data-testid="phone-partner-room"]'))`), false);
  await clickPhoneControl(browser, "phone-contact-row");
  await browser.waitUntil(`document.querySelector('[data-testid="phone-peer-profile"]')?.innerText.includes("Bob")`, "Bob's profile opens");
  await clickPhoneControl(browser, "phone-peer-message");
  await browser.waitUntil(
    `[...document.querySelectorAll('[data-testid="phone-partner-room"] .ap-bubble')].some(el => el.innerText === ${JSON.stringify(msg)})`,
    "Bob chat displays the exact decrypted message in a bubble",
  );
  await assertUnoccludedInViewport(browser, '[data-testid="phone-partner-input"]', "decrypted message composer");
  await assertUnoccludedInViewport(browser, '[data-testid="phone-partner-back"]', "chat back button");
  assert.equal(await browser.eval(`document.querySelector('[data-testid="phone-partner-send"]').disabled`), true, "empty draft must not send");
  await clickPhoneControl(browser, "phone-partner-back");
  await browser.waitUntil(`Boolean(document.querySelector('[data-testid="assistant-phone-partners"]'))`, "return to partners");
  await clickPhoneControl(browser, "assistant-phone-collapse-btn");
  await browser.waitUntil(`!document.querySelector('[data-testid="assistant-phone-shell"]')`, "phone collapsed");
}

describe("P0 Zero-Init Auto-Grant Real Chrome UI Acceptance (Light + Dark)", () => {
  test("[QA P1-5 & Product P1-2] Desktop single-flight hydration prevents vaultSyncKey split and server switch tears down old engine", async () => {
    const mem = new Map<string, string>();
    const origLs = (globalThis as Record<string, unknown>).localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => { mem.set(k, v); },
        removeItem: (k: string) => { mem.delete(k); },
        clear: () => { mem.clear(); },
      },
    });
    try {
      const serverA = "https://sf-hydration-a.example.com";
      const [k1, k2, k3] = await Promise.all([
        hydrateDesktopTeaVaultSyncKey(serverA),
        hydrateDesktopTeaVaultSyncKey(serverA),
        hydrateDesktopTeaVaultSyncKey(serverA),
      ]);
      assert.equal(k1, k2, "Concurrent hydration must return identical single-flight vaultSyncKey");
      assert.equal(k2, k3);

      // Concurrent ensureTeaHouseStarted() on demo://local returns identical engine instance;
      // switching server immediately tears down the old engine & clears stale identity.
      stopTeaHouse();
      settingsStore.set({ server: "demo://local", deviceId: "desk-switch-a" });
      assistantStore.set((p) => ({ ...p, settings: { ...p.settings, teaHouseEnabled: true } }));
      const [e1, e2] = await Promise.all([ensureTeaHouseStarted(), ensureTeaHouseStarted()]);
      assert.ok(e1 && e1 === e2, "Concurrent ensureTeaHouseStarted must coalesce into one engine");
      assert.ok(teaHouseStore.get().ready && teaHouseStore.get().identity);

      settingsStore.set({ server: "https://switched-server-b.example.com", deviceId: "desk-switch-b" });
      assert.equal(teaHouseStore.get().ready, false, "Switching server must tear down old TeaHouseEngine immediately");
      assert.equal(teaHouseStore.get().identity, null, "Switching server must clear previous server identity");
    } finally {
      stopTeaHouse();
      assistantStore.set((p) => ({ ...p, settings: { ...p.settings, teaHouseEnabled: false } }));
      if (origLs === undefined) delete (globalThis as Record<string, unknown>).localStorage;
      else Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: origLs });
    }
  });

  test("Auto-grant reaches chat seamlessly with 0 一键初始化 button; offline populated state calmly waits -> auto-enters on primary wake", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) { t.skip("No Chrome/Chromium binary found"); return; }

    let RelayCtor: typeof import("../../relay/src/server.ts").Relay;
    let NodeWsCtor: Parameters<typeof connectGranterWs>[0];
    try {
      ({ Relay: RelayCtor } = await import("../../relay/src/server.ts"));
      const wsSpec = "../../relay/node_modules/ws/wrapper.mjs";
      ({ WebSocket: NodeWsCtor } = (await import(wsSpec)) as { WebSocket: Parameters<typeof connectGranterWs>[0] });
    } catch (err) {
      if ((err as { code?: string } | null)?.code === "ERR_MODULE_NOT_FOUND") {
        t.skip("Standalone apps/desktop CI runner without apps/relay");
        return;
      }
      throw err;
    }

    const tmpRelayDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-zero-init-ui-relay-"));
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-zero-init-ui-vite-"));
    const relay = new RelayCtor({
      dbPath: path.join(tmpRelayDir, "relay.db"),
      adminToken: "admin-zero-init-ui",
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
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
      fs.rmSync(tmpRelayDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    });

    const relayPort = await relay.listen(0, "127.0.0.1");
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const primaryMac = relay.store.createDevice({ kind: "viewer", name: "主力 Mac" });
    const freshChromeA = relay.store.createDevice({ kind: "viewer", name: "新浏览器 A" });
    const freshChromeB = relay.store.createDevice({ kind: "viewer", name: "新浏览器 B" });
    const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });

    await fetch(`${relayUrl}/v1/assistant/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${primaryMac.token}` },
      body: JSON.stringify({ teaHouseEnabled: true }),
    });
    await fetch(`${relayUrl}/v1/lifecycle/onboarding`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${primaryMac.token}` },
      body: JSON.stringify({ status: "completed", lastStep: "ready" }),
    });

    // Seed primary Mac with a real friend (Bob) + E2EE message
    const primaryEng = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, primaryMac.token),
      deviceId: primaryMac.device.id,
      accountId: "default",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "主力 Alice",
    });
    const bobEng = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, bobDev.token),
      deviceId: bobDev.device.id,
      accountId: "bob",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "好友 Bob",
    });
    await Promise.all([primaryEng.init(), bobEng.init()]);
    const inv = await primaryEng.createInvite("dm");
    const joined = await bobEng.acceptInvite(inv.url);
    await primaryEng.syncAll();
    const secretChatMsg = "端到端自动授钥实机验证消息_B15";
    await primaryEng.sendMessage(joined.room.id, secretChatMsg);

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
    const buildInitScript = (theme: "light" | "dark", dev: typeof freshChromeA) => `
      localStorage.clear();
      sessionStorage.clear();
      // Remember transients too: a briefly exposed reset CTA, waiting screen
      // during an online grant, or erroneous lock toast must not pass by timing.
      const audit = window.partnerAudit = { waiting: false, oneClick: false, lockError: false };
      new MutationObserver(() => {
        const shell = document.querySelector('[data-testid="assistant-phone-shell"]');
        audit.waiting ||= !!shell?.querySelector('[data-testid="tea-sync-waiting-card"]');
        audit.oneClick ||= !!shell?.textContent.includes("一键初始化");
        audit.lockError ||= [...document.querySelectorAll(".toast-item.error")].some(el => el.textContent.includes("同步加密钥匙"));
      }).observe(document, { childList: true, subtree: true, characterData: true });
      localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
        server: ${JSON.stringify(relayUrl)},
        lastServer: ${JSON.stringify(relayUrl)},
        deviceName: ${JSON.stringify(dev.device.name)},
        deviceId: ${JSON.stringify(dev.device.id)},
        token: ${JSON.stringify(dev.token)}
      }));
      localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
        theme: ${JSON.stringify(theme)},
        onboarding: "done",
        tutorialStatus: 2,
        h5LayoutMode: "desktop"
      }));
    `;

    // SCENARIO A (Light): Primary Mac is ONLINE on WS -> Fresh Chrome A opens Partner tab
    // -> Automatic X25519 grant unlocks Bob contact with 0 clicks & 0 一键初始化!
    let primaryWs = await connectGranterWs(NodeWsCtor, relayPort, primaryMac.token, primaryEng);
    t.after(async () => { await primaryWs.close(); });

    await browser.setViewport(1440, 900);
    await browser.setColorScheme("light");
    await browser.navigate(appUrl, buildInitScript("light", freshChromeA));
    await openPartnerStage(browser);

    await assertAutoGrantedChat(browser, secretChatMsg);
    assert.deepEqual(await browser.eval("window.partnerAudit"), { waiting: false, oneClick: false, lockError: false },
      "online auto-grant must skip waiting and error states completely");

    // SCENARIO B (Dark -> Light): Primary Mac is OFFLINE -> Fresh Chrome B opens Partner tab
    // -> Shows calm "正在自动同步加密钥匙…" banner (0 一键初始化, 0 clip/occlusion)
    // -> Primary Mac comes back online & calls syncAll() -> Chrome B AUTOMATICALLY unlocks contacts without user action, then opens verified chat on request.
    await primaryWs.close();
    await browser.setColorScheme("dark");
    await browser.navigate(appUrl, buildInitScript("dark", freshChromeB));
    await openPartnerStage(browser);

    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-sync-waiting-card"][data-sync-mode="has-data"]'))`,
      "Chrome B displays calm waiting card while primary Mac is offline",
    );
    for (const theme of ["dark", "light"] as const) {
      await browser.setColorScheme(theme);
      await browser.eval(`import("/src/lib/store.ts").then(m => m.updateSettings({theme: ${JSON.stringify(theme)}}))`);
      await browser.waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${theme} applied to page and phone`);
      await assertUnoccludedInViewport(browser, '[data-testid="tea-open-sync-settings-btn"]', `${theme} sync settings btn`);
      await assertUnoccludedInViewport(browser, '[data-testid="assistant-phone-collapse-btn"]', `${theme} collapse phone`);
    }
    const waitText = await browser.eval<string>(`document.querySelector('[data-testid="assistant-phone-shell"]')?.innerText || ""`);
    assert.ok(waitText.includes("正在自动同步加密钥匙…"));
    assert.ok(waitText.includes("主力 Mac"));
    assert.equal(waitText.includes("一键初始化"), false);

    // Primary Mac wakes up -> syncAll() fulfills pending X25519 grant -> Chrome B automatically unlocks contacts and lets the user open the decrypted chat.
    primaryWs = await connectGranterWs(NodeWsCtor, relayPort, primaryMac.token, primaryEng);
    await primaryEng.syncAll();
    await assertAutoGrantedChat(browser, secretChatMsg);
    assert.deepEqual(await browser.eval("window.partnerAudit"), { waiting: true, oneClick: false, lockError: false },
      "offline primary must show the waiting card, not an error or reset action");

    assert.deepEqual(browser.pageErrors, [], `Zero page errors allowed: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `Zero console errors allowed: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
