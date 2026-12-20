/**
 * Wave 2 Module #1 — Real Headless Chromium Light+Dark & Wide+Narrow Acceptance Gate
 * for Tea Circle v2 (Desktop Companion Panel + Full Stage + Modals + Real Relay Invite Landing Page).
 *
 * CI-safe invariants:
 * - Built-in Node global `WebSocket` (zero external `ws` import)
 * - Ephemeral loopback ports (`port: 0`) for both Vite and Relay
 * - Isolated `os.tmpdir()` Vite `cacheDir`, Chrome `userDataDir`, and Relay SQLite dir
 * - Only filters codec-less Linux headless Chromium `[app.resource] failed to load <video>`
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { deriveTeaIdentityId } from "@herdr-pocket/protocol";
import {
  acquireTeaSurfaceActive,
  setTeaSideExpanded,
  teaHouseStore,
} from "../src/lib/teaHouse.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 18_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

const FORBIDDEN_VISIBLE_COPY = [
  "邀请别人喝一杯茶",
  "邀你喝杯茶",
  "喝杯茶",
  "喝茶",
  "茶友",
  "茶桌",
  "端到端加密",
  "指纹",
] as const;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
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
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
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
        // Only filter codec-less Linux headless Chromium avatar <video> fallback log.
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-teacircle-v2-cdp-"));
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
          () => finish(new Error(`Timed out waiting for headless Chrome DevTools port (${stderr.slice(0, 300)})`)),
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
        proc.on("exit", (code) => {
          finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
        });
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
          // retry until DevTools HTTP endpoint responds
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener(
          "open",
          () => {
            clearTimeout(wsTimer);
            resolve();
          },
          { once: true },
        );
        ws.addEventListener(
          "error",
          () => {
            clearTimeout(wsTimer);
            reject(new Error("CDP WebSocket open failed"));
          },
          { once: true },
        );
      });

      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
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
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number, mobile = false): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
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
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", {
        source: initScript,
      })) as { identifier?: string };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil("document.readyState === 'complete'", "page readyState complete");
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
      `JSON.stringify({
        href: location.href,
        theme: document.documentElement.getAttribute("data-theme"),
        bodyText: (document.body?.innerText || "").slice(0, 500)
      })`,
    ).catch(() => "diag-failed");
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await exitP;
    if (this.proc.exitCode === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface SurfaceAuditResult {
  checkedControls: number;
  clipped: string[];
  occluded: string[];
  pinkViolations: string[];
  forbiddenTextHits: string[];
}

function buildSurfaceAuditScript(rootSelector: string): string {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(rootSelector)});
    if (!root) return { checkedControls: 0, clipped: ["MISSING_ROOT:" + ${JSON.stringify(rootSelector)}], occluded: [], pinkViolations: [], forbiddenTextHits: [] };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clipped = [];
    const occluded = [];
    const pinkViolations = [];
    const forbidden = ${JSON.stringify(FORBIDDEN_VISIBLE_COPY)};
    const visibleText = (root.innerText || "");
    const forbiddenTextHits = forbidden.filter((term) => visibleText.includes(term));

    const pinkRgbRe = /rgb\\(\\s*(?:219,\\s*39,\\s*119|244,\\s*63,\\s*94|244,\\s*114,\\s*182|253,\\s*242,\\s*248)\\s*\\)|rgba\\(\\s*(?:219,\\s*39,\\s*119|244,\\s*63,\\s*94|244,\\s*114,\\s*182)/i;
    const nodes = [root, ...root.querySelectorAll("*")];
    for (const el of nodes) {
      if (!(el instanceof HTMLElement)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const bgImg = cs.backgroundImage || "";
      const bgCol = cs.backgroundColor || "";
      if (/linear-gradient|conic-gradient/i.test(bgImg)) {
        pinkViolations.push((el.dataset?.testid || el.className || el.tagName) + " bgImg=" + bgImg.slice(0, 80));
      }
      if (pinkRgbRe.test(bgCol) || pinkRgbRe.test(bgImg)) {
        pinkViolations.push((el.dataset?.testid || el.className || el.tagName) + " pinkColor=" + bgCol);
      }
    }

    const controls = [...root.querySelectorAll("button, a[href], input")];
    let checkedControls = 0;
    const rootRect = root.getBoundingClientRect();
    if (rootRect.left < -1 || rootRect.top < -1 || rootRect.right > vw + 1 || rootRect.bottom > vh + 1) {
      clipped.push("ROOT_BOUNDS rect=" + JSON.stringify({ l: Math.round(rootRect.left), t: Math.round(rootRect.top), r: Math.round(rootRect.right), b: Math.round(rootRect.bottom), vw, vh }));
    }
    for (const el of controls) {
      if (!(el instanceof HTMLElement)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      // Skip items scrolled partially/fully beyond a vertical scroll container's fold
      const scrollHost = el.closest(".tea-roster-col, .tea-side-thread-msgs, .tea-roster-list, .tea-chat-body");
      if (scrollHost && scrollHost !== el && root.contains(scrollHost)) {
        const sr = scrollHost.getBoundingClientRect();
        if (r.top < sr.top - 1 || r.bottom > sr.bottom + 1) continue;
      } else if (r.bottom <= rootRect.top + 1 || r.top >= rootRect.bottom - 1) {
        continue;
      }
      checkedControls += 1;
      const label = el.dataset?.testid || el.id || (el.textContent || "").trim().slice(0, 24) || el.tagName;
      if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
        clipped.push(label + " rect=" + JSON.stringify({ l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), vw, vh }));
        continue;
      }
      const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
        occluded.push(label + " hit=" + (hit ? (hit.getAttribute("data-testid") || hit.className || hit.tagName) : "null"));
      }
    }
    return { checkedControls, clipped, occluded, pinkViolations, forbiddenTextHits };
  })()`;
}

describe("Wave 2 Module #1: Tea Circle v2 Real Headless Chrome Light+Dark & Wide+Narrow Acceptance", () => {
  test("Store invariants: ref-counted teaSurfaceActive survives 210ms side->full overlap & 2-col expand clears ghost unread", () => {
    const releaseSide = acquireTeaSurfaceActive("side");
    assert.equal(teaHouseStore.get().teaSurfaceActive, true);
    const releaseFull = acquireTeaSurfaceActive("full");
    assert.equal(teaHouseStore.get().teaSurfaceActive, true);
    // Side panel unmounts 210ms after full stage mounts -> MUST stay true!
    releaseSide();
    assert.equal(teaHouseStore.get().teaSurfaceActive, true, "Side card unmount must NOT clobber full-stage teaSurfaceActive");
    // Releasing side again is idempotent
    releaseSide();
    assert.equal(teaHouseStore.get().teaSurfaceActive, true);
    // Releasing full restores false
    releaseFull();
    assert.equal(teaHouseStore.get().teaSurfaceActive, false);

    // P1-2: Expanding 2-col split auto-selects room and immediately clears unread count (zero ghost unread 1)
    teaHouseStore.set((prev) => ({
      ...prev,
      rooms: [
        {
          id: "dm_p1_2_test",
          kind: "dm",
          title: "测试好友",
          lastSeq: 1,
          updatedAt: Date.now(),
          members: [],
        },
      ],
      activeRoomId: null,
      sideThreadRoomId: null,
      sideExpanded: false,
      unreadByRoom: { dm_p1_2_test: 1 },
    }));
    setTeaSideExpanded(true);
    assert.equal(teaHouseStore.get().sideExpanded, true);
    assert.equal(teaHouseStore.get().sideThreadRoomId, "dm_p1_2_test");
    assert.equal(teaHouseStore.get().activeRoomId, "dm_p1_2_test");
    assert.equal(teaHouseStore.get().unreadByRoom.dm_p1_2_test ?? 0, 0, "Expanding 2-col split must clear ghost unread");
    setTeaSideExpanded(false);
    assert.equal(teaHouseStore.get().sideThreadRoomId, null);
  });

  test("Desktop Tea Circle (Light + Dark, Wide 1440x900 + Narrow 960x780): monochrome hairline, phone-companion & 2-col split, pulsing pure-white avatars, 0 clipping/occlusion/errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-teacircle-v2-"));

    try {
      const ephemeralPort = await reserveLoopbackPort();
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        server: { host: "127.0.0.1", port: ephemeralPort, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();
      const addr = vite.httpServer?.address();
      assert.ok(addr && typeof addr === "object");
      const baseUrl = `http://127.0.0.1:${addr.port}/`;

      browser = await HeadlessCdpSession.launch(chromeBin);

      for (const theme of ["light", "dark"] as const) {
        await browser.setViewport(1440, 900);
        await browser.setColorScheme(theme);

        const initScript = `
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: "demo://local",
            lastServer: "demo://local",
            deviceName: "TeaCircle QA",
            deviceId: "demo-viewer",
            token: "demo"
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: ${JSON.stringify(theme)},
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop"
          }));
        `;
        await browser.navigate(baseUrl, initScript);

        // 1. Open Settings -> 实验性功能 -> enable Tea Circle switch
        await browser.waitUntil<boolean>(
          `(() => {
            const btn = document.querySelector('button[data-tour="sidebar-settings"]');
            if (btn instanceof HTMLElement && btn.getClientRects().length > 0) { btn.click(); return true; }
            return false;
          })()`,
          `[${theme}] click sidebar settings button`,
        );

        await browser.waitUntil<boolean>(
          `(() => {
            const navBtns = [...document.querySelectorAll(".settings-frame button")];
            const expBtn = navBtns.find((b) => (b.textContent || "").includes("实验性功能"));
            if (expBtn instanceof HTMLElement) { expBtn.click(); return true; }
            return false;
          })()`,
          `[${theme}] open Experimental settings pane`,
        );

        await browser.waitUntil<boolean>(
          `(() => {
            const sw = document.querySelector('[data-testid="exp-tea-house-switch"]');
            if (!(sw instanceof HTMLElement)) return false;
            if (sw.getAttribute("aria-checked") !== "true" && sw.getAttribute("data-state") !== "checked") {
              sw.click();
              return false;
            }
            return true;
          })()`,
          `[${theme}] toggle exp-tea-house-switch ON`,
        );

        // Close Settings & switch to Assistant workbench
        await browser.eval(`(() => {
          const closeBtn = document.querySelector('.settings-frame button[aria-label="关闭设置"], .settings-frame .sf-close');
          if (closeBtn instanceof HTMLElement) closeBtn.click();
          else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        })()`);

        await browser.waitUntil<boolean>(
          `(() => {
            const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) { asstBtn.click(); return true; }
            return false;
          })()`,
          `[${theme}] switch to Assistant stage`,
        );

        // 2. Open right companion card -> click 茶话会 row
        await browser.waitUntil<boolean>(
          `(() => {
            const card = document.getElementById("assistant-profile");
            if (card && card.getClientRects().length > 0) return true;
            const toggle = document.querySelector('[data-testid="assistant-profile-toggle"]');
            if (toggle instanceof HTMLElement) { toggle.click(); }
            return false;
          })()`,
          `[${theme}] open #assistant-profile companion card`,
        );

        await browser.waitUntil<boolean>(
          `(() => {
            const row = document.querySelector('[data-testid="dot-teahouse-row"]');
            if (row instanceof HTMLElement && row.getClientRects().length > 0) { row.click(); return true; }
            return false;
          })()`,
          `[${theme}] click dot-teahouse-row`,
        );

        await browser.waitUntil<boolean>(
          `(() => {
            const card = document.getElementById("assistant-profile");
            if (!card || card.getAttribute("data-motion") !== "open") return false;
            const hasRow = Boolean(card.querySelector('[data-testid="tea-side-panel"] [data-testid="tea-side-dm-row"]'));
            if (!hasRow) return false;
            const r = card.getBoundingClientRect();
            return r.width >= 360 && r.right <= window.innerWidth - 10;
          })()`,
          `[${theme}] Tea Circle phone-companion panel settled and populated`,
        );

        // Assert phone-companion width (~396px), zero clipping, zero occlusion, zero pink, zero awkward copy
        const companionWidth = await browser.eval<number>(
          `Math.round(document.getElementById("assistant-profile").getBoundingClientRect().width)`,
        );
        assert.ok(
          companionWidth >= 360 && companionWidth <= 424,
          `[${theme}] Expected phone-companion side width 360..424px, got ${companionWidth}px`,
        );

        const sideAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript("#assistant-profile"));
        assert.ok(sideAudit.checkedControls >= 6, `[${theme}] expected >= 6 visible controls in side panel`);
        assert.deepEqual(sideAudit.clipped, [], `[${theme}] side panel clipped: ${JSON.stringify(sideAudit.clipped)}`);
        assert.deepEqual(sideAudit.occluded, [], `[${theme}] side panel occluded: ${JSON.stringify(sideAudit.occluded)}`);
        assert.deepEqual(sideAudit.pinkViolations, [], `[${theme}] side panel pink violations: ${JSON.stringify(sideAudit.pinkViolations)}`);
        assert.deepEqual(sideAudit.forbiddenTextHits, [], `[${theme}] side panel awkward copy: ${JSON.stringify(sideAudit.forbiddenTextHits)}`);

        const topbarAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript(".v3-asst-topbar"));
        assert.deepEqual(topbarAudit.clipped, [], `[${theme}] topbar clipped`);
        assert.deepEqual(topbarAudit.occluded, [], `[${theme}] topbar occluded: ${JSON.stringify(topbarAudit.occluded)}`);

        // 3. Switch segmented tabs (好友 -> 名片 -> 消息) and verify clean state transitions
        await browser.eval(`document.querySelector('[data-testid="tea-comp-tab-contacts"]').click()`);
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="tea-side-contacts-view"] [data-testid="tea-contact-row"]'))`,
          `[${theme}] contacts tab renders friends`,
        );
        await browser.eval(`document.querySelector('[data-testid="tea-comp-tab-card"]').click()`);
        await browser.waitUntil<boolean>(
          `document.querySelector('[data-testid="tea-comp-tab-card"]')?.getAttribute("aria-selected") === "true"`,
          `[${theme}] card tab selected`,
        );
        await browser.eval(`document.querySelector('[data-testid="tea-comp-tab-chats"]').click()`);

        // 4. Click 展开双栏 -> verify 2-column split (~640px) with BOTH roster + thread visible, 0 occlusion, then 收为单栏
        await browser.eval(`document.querySelector('[data-testid="tea-side-toggle-wide-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('#assistant-profile.is-tea-wide') && document.querySelector('[data-testid="tea-side-thread"]'))`,
          `[${theme}] 2-column expanded split visible`,
        );
        // Wait for width transition to settle
        await new Promise((r) => setTimeout(r, 280));
        const wideWidth = await browser.eval<number>(
          `Math.round(document.getElementById("assistant-profile").getBoundingClientRect().width)`,
        );
        assert.ok(wideWidth >= 560, `[${theme}] Expected expanded 2-column width >= 560px, got ${wideWidth}px`);
        // P1-2 regression: active row in 2-col expanded view must have 0 ghost unread badge
        const activeRowUnread = await browser.eval<string | null>(
          `document.querySelector('#assistant-profile.is-tea-wide .tea-row.is-active .tea-unread')?.textContent?.trim() ?? null`,
        );
        assert.equal(activeRowUnread, null, `[${theme}] Active row after 2-col expand must have zero ghost unread badge`);
        const wideAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript("#assistant-profile"));
        assert.deepEqual(wideAudit.clipped, [], `[${theme}] 2-col clipped: ${JSON.stringify(wideAudit.clipped)}`);
        assert.deepEqual(wideAudit.occluded, [], `[${theme}] 2-col occluded: ${JSON.stringify(wideAudit.occluded)}`);
        assert.deepEqual(wideAudit.pinkViolations, [], `[${theme}] 2-col pink violations: ${JSON.stringify(wideAudit.pinkViolations)}`);

        // Verify pure-white avatar flash pulse & zero idle animation when blurred
        await browser.eval(`document.querySelector('[data-testid="tea-self-avatar-pulse-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `document.querySelector('[data-testid="tea-self-avatar-pulse-btn"]')?.classList.contains("is-flash")`,
          `[${theme}] avatar click triggers flash pulse`,
        );
        const blurFrozenAnim = await browser.eval<string>(`(() => {
          document.documentElement.setAttribute("data-app-focused", "false");
          const btn = document.querySelector('[data-testid="tea-self-avatar-pulse-btn"]');
          const anim = btn ? getComputedStyle(btn).animationName : "";
          document.documentElement.setAttribute("data-app-focused", "true");
          return anim;
        })()`);
        assert.equal(blurFrozenAnim, "none", `[${theme}] Unfocused window must freeze avatar animation to 0 idle wakeups`);

        // Collapse back to single column (bidirectional reversibility)
        await browser.eval(`document.querySelector('[data-testid="tea-side-toggle-wide-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('#assistant-profile.is-tea-wide')`,
          `[${theme}] collapse back to single column`,
        );

        // 5. Open Invite Modal -> verify real pure-white animated avatar loaded + click flash + zero pink + zero awkward copy
        await browser.eval(`document.querySelector('[data-testid="tea-side-quick-invite-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-invite-avatar-pulse-btn"] img');
            return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
          })()`,
          `[${theme}] Invite modal pure-white animated avatar loaded`,
        );
        const inviteModalAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript('[data-testid="tea-invite-modal"]'));
        assert.deepEqual(inviteModalAudit.clipped, [], `[${theme}] invite modal clipped`);
        assert.deepEqual(inviteModalAudit.occluded, [], `[${theme}] invite modal occluded`);
        assert.deepEqual(inviteModalAudit.pinkViolations, [], `[${theme}] invite modal pink: ${JSON.stringify(inviteModalAudit.pinkViolations)}`);
        assert.deepEqual(inviteModalAudit.forbiddenTextHits, [], `[${theme}] invite modal awkward copy: ${JSON.stringify(inviteModalAudit.forbiddenTextHits)}`);
        // P1-3 regression: 打开名片 (.pk-btn.soft) in invite modal MUST be monochrome (zero blue tint)
        const openCardBtnChroma = await browser.eval<{ bgDelta: number; fgDelta: number; bg: string; fg: string }>(`(() => {
          const btn = document.querySelector('[data-testid="tea-preview-invite-btn"]');
          const cs = getComputedStyle(btn);
          const parseRgb = (s) => {
            const m = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i.exec(s || "");
            return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
          };
          const [br, bg, bb] = parseRgb(cs.backgroundColor);
          const [fr, fg, fb] = parseRgb(cs.color);
          return {
            bgDelta: Math.max(br, bg, bb) - Math.min(br, bg, bb),
            fgDelta: Math.max(fr, fg, fb) - Math.min(fr, fg, fb),
            bg: cs.backgroundColor,
            fg: cs.color,
          };
        })()`);
        assert.ok(
          openCardBtnChroma.bgDelta <= 24 && openCardBtnChroma.fgDelta <= 24,
          `[${theme}] tea-preview-invite-btn must be monochrome, got bg=${openCardBtnChroma.bg} fg=${openCardBtnChroma.fg}`,
        );

        // Trigger Friend Confirm Card -> verify dual-avatar monochrome bridge -> accept friend
        await browser.eval(`document.querySelector('[data-testid="tea-demo-incoming-invite-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="tea-confirm-invite-modal"]'))`,
          `[${theme}] Confirm add friend modal visible`,
        );
        const confirmAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript('[data-testid="tea-confirm-invite-modal"]'));
        assert.deepEqual(confirmAudit.pinkViolations, [], `[${theme}] confirm card pink: ${JSON.stringify(confirmAudit.pinkViolations)}`);
        assert.deepEqual(confirmAudit.forbiddenTextHits, [], `[${theme}] confirm card awkward copy: ${JSON.stringify(confirmAudit.forbiddenTextHits)}`);
        assert.deepEqual(confirmAudit.occluded, [], `[${theme}] confirm card occluded`);
        await browser.eval(`document.querySelector('[data-testid="tea-accept-invite-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('[data-testid="tea-confirm-invite-modal"]')`,
          `[${theme}] Confirm modal closed after accepting friend`,
        );

        // 6. Open a side thread, then expand from side card -> full stage via tea-side-expand-full-btn and wait 400ms (>210ms side unmount race!)
        await browser.waitUntil<boolean>(
          `(() => {
            const btn = document.querySelector('[data-testid="tea-side-expand-full-btn"]');
            if (btn instanceof HTMLElement && btn.getClientRects().length > 0) return true;
            const dmRow = document.querySelector('[data-testid="tea-side-dm-row"]');
            if (dmRow instanceof HTMLElement) dmRow.click();
            return false;
          })()`,
          `[${theme}] side thread open with tea-side-expand-full-btn visible`,
        );
        await browser.eval(`document.querySelector('[data-testid="tea-side-expand-full-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="tea-full-stage"]'))`,
          `[${theme}] Full-stage Tea Circle visible after clicking side expand button`,
        );
        // P0-4 regression: wait well past 210ms useMotionPresence side-card unmount -> QuotaAlertDock MUST stay hidden!
        await new Promise((r) => setTimeout(r, 400));
        const quotaVisibleAfterTransition = await browser.eval<boolean>(
          `Boolean(document.querySelector('[data-testid="quota-alert-card"]'))`,
        );
        assert.equal(
          quotaVisibleAfterTransition,
          false,
          `[${theme}] QuotaAlertDock must remain hidden 400ms after side->full transition (zero boolean overwrite race)`,
        );
        // P2-2 regression: dark full-stage pinned pure-white avatars keep crisp 1px hairline + padding-box clip
        const pinnedAvatarStyle = await browser.eval<{ borderW: string; bgClip: string } | null>(`(() => {
          const el = document.querySelector('[data-testid="tea-full-stage"] .tea-pinned-shell');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { borderW: cs.borderTopWidth, bgClip: cs.backgroundClip };
        })()`);
        if (pinnedAvatarStyle) {
          assert.equal(pinnedAvatarStyle.borderW, "1px", `[${theme}] pinned avatar must have 1px hairline border`);
          assert.equal(pinnedAvatarStyle.bgClip, "padding-box", `[${theme}] pinned avatar must use padding-box clip`);
        }
        const fullAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript('[data-testid="tea-full-stage"]'));
        assert.deepEqual(fullAudit.clipped, [], `[${theme}] full-stage clipped: ${JSON.stringify(fullAudit.clipped)}`);
        assert.deepEqual(fullAudit.occluded, [], `[${theme}] full-stage occluded: ${JSON.stringify(fullAudit.occluded)}`);
        assert.deepEqual(fullAudit.pinkViolations, [], `[${theme}] full-stage pink: ${JSON.stringify(fullAudit.pinkViolations)}`);
        assert.deepEqual(fullAudit.forbiddenTextHits, [], `[${theme}] full-stage awkward copy: ${JSON.stringify(fullAudit.forbiddenTextHits)}`);

        // Send a message in full-stage Tea Circle
        const probeMsg = `真浏览器端到端消息-${theme}`;
        await browser.eval(`(() => {
          const inp = document.querySelector('[data-testid="tea-full-input"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(inp, ${JSON.stringify(probeMsg)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await browser.waitUntil<boolean>(
          `(() => {
            const btn = document.querySelector('[data-testid="tea-full-send-btn"]');
            if (btn instanceof HTMLButtonElement && !btn.disabled) { btn.click(); return true; }
            return false;
          })()`,
          `[${theme}] submit full-stage Tea Circle message`,
        );
        await browser.waitUntil<boolean>(
          `(document.querySelector('[data-testid="tea-message-list"]')?.innerText || "").includes(${JSON.stringify(probeMsg)})`,
          `[${theme}] sent message visible in Tea Circle timeline`,
        );

        // Shrink back to side card (bidirectional reversibility)
        await browser.eval(`document.querySelector('[data-testid="tea-shrink-to-sidecard-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('[data-testid="tea-full-stage"]') && Boolean(document.getElementById("assistant-profile"))`,
          `[${theme}] shrink back to side card cleanly`,
        );

        // 7. Narrow viewport (960x780) zero-clipping & zero-occlusion gate (re-open profile if resize closed it)
        await browser.setViewport(960, 780);
        await new Promise((r) => setTimeout(r, 260));
        await browser.waitUntil<boolean>(
          `(() => {
            const card = document.getElementById("assistant-profile");
            if (card && card.getAttribute("data-motion") === "open" && card.getClientRects().length > 0) return true;
            const toggle = document.querySelector('[data-testid="assistant-profile-toggle"]');
            if (toggle instanceof HTMLElement && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
            return false;
          })()`,
          `[${theme}][960x780] narrow exclusive Tea Circle panel open`,
        );
        await new Promise((r) => setTimeout(r, 260));
        const narrowAudit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript("#assistant-profile"));
        assert.ok(narrowAudit.checkedControls >= 4, `[${theme}][960x780] expected >= 4 visible controls`);
        assert.deepEqual(narrowAudit.clipped, [], `[${theme}][960x780] narrow side panel clipped: ${JSON.stringify(narrowAudit.clipped)}`);
        assert.deepEqual(narrowAudit.occluded, [], `[${theme}][960x780] narrow side panel occluded: ${JSON.stringify(narrowAudit.occluded)}`);
        assert.deepEqual(narrowAudit.pinkViolations, [], `[${theme}][960x780] narrow side panel pink: ${JSON.stringify(narrowAudit.pinkViolations)}`);
        assert.deepEqual(narrowAudit.forbiddenTextHits, [], `[${theme}][960x780] narrow side panel awkward copy: ${JSON.stringify(narrowAudit.forbiddenTextHits)}`);
      }

      assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors allowed: ${JSON.stringify(browser.pageErrors)}`);
      assert.deepEqual(browser.consoleErrors, [], `Zero console errors allowed: ${JSON.stringify(browser.consoleErrors)}`);
    } finally {
      await browser?.close();
      await vite?.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });

  test("Real Relay /tea/invite/:token Landing Page in Headless Chrome (Light + Dark, Desktop 1280x800 + Mobile 390x844)", async (t) => {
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
        t.skip("Standalone apps/desktop CI runner does not install apps/relay workspace dependencies (Relay landing page is covered in Relay & E2E suites)");
        return;
      }
      throw err;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-relay-landing-chrome-"));
    const relay = new RelayCtor({
      dbPath: path.join(tmpDir, "relay.db"),
      adminToken: "admin-chrome-landing",
      publicUrl: "https://pocket.example.com",
      log: () => {},
      releasePollIntervalMs: 0,
    });
    let browser: HeadlessCdpSession | null = null;

    try {
      const port = await relay.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const viewer = relay.store.createDevice({ kind: "viewer", name: "QA Mac" });

      // Register real signed Tea Circle identity & create invite
      const { publicKey: edPub, privateKey: edPriv } = generateKeyPairSync("ed25519");
      const signPublicKey = edPub.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
      const dhPublicKey = Buffer.alloc(32, 7).toString("base64url");
      const identityId = deriveTeaIdentityId(signPublicKey, dhPublicKey);
      const proofSignature = sign(
        null,
        Buffer.from(`herdr-tea-bind-v1:${identityId}:${viewer.device.id}:${dhPublicKey}`, "utf8"),
        edPriv,
      ).toString("base64url");

      const regRes = await fetch(`${base}/v1/tea/identity`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${viewer.token}` },
        body: JSON.stringify({
          displayName: "小羊",
          avatarId: "xiaoyang-color",
          bio: "确认后，你们和各自的助理都可以在茶话会里即时互通",
          specialties: ["前端架构", "排障调试", "跨端同步"],
          signPublicKey,
          dhPublicKey,
          proofSignature,
        }),
      });
      assert.equal(regRes.status, 200);

      const invRes = await fetch(`${base}/v1/tea/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${viewer.token}` },
        body: JSON.stringify({ kind: "dm", handshakeMac: Buffer.alloc(32, 3).toString("base64url") }),
      });
      assert.equal(invRes.status, 200);
      const { token } = (await invRes.json()) as { token: string };

      browser = await HeadlessCdpSession.launch(chromeBin);
      const landingUrl = `${base}/tea/invite/${encodeURIComponent(token)}#k=clientOnlyFragmentSecret`;

      for (const scheme of ["light", "dark"] as const) {
        for (const vp of [
          { w: 1280, h: 800, mobile: false },
          { w: 390, h: 844, mobile: true },
        ]) {
          await browser.setColorScheme(scheme);
          await browser.setViewport(vp.w, vp.h, vp.mobile);
          await browser.navigate(landingUrl);

          // Real pure-white animated avatar loads with non-zero dimensions
          await browser.waitUntil<boolean>(
            `(() => {
              const img = document.querySelector("#btn-avatar-pulse img");
              return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
            })()`,
            `[${scheme}][${vp.w}x${vp.h}] landing pure-white animated avatar loaded`,
          );

          // Clicking avatar triggers flash pulse
          await browser.eval(`document.getElementById("btn-avatar-pulse").click()`);
          const flashed = await browser.eval<boolean>(
            `document.getElementById("btn-avatar-pulse").classList.contains("is-flash")`,
          );
          assert.equal(flashed, true, `[${scheme}][${vp.w}x${vp.h}] clicking avatar must trigger .is-flash`);

          // #k= fragment preserved strictly client-side in open-app & open-web links
          const hrefs = await browser.eval<{ app: string; web: string }>(`({
            app: document.getElementById("btn-open-app").getAttribute("href") || "",
            web: document.getElementById("btn-open-web").getAttribute("href") || ""
          })`);
          assert.ok(hrefs.app.includes("#k=clientOnlyFragmentSecret"));
          assert.ok(hrefs.web.includes("#k=clientOnlyFragmentSecret"));

          // Full monochrome hairline + zero clipping + zero occlusion + zero awkward copy audit
          const audit = await browser.eval<SurfaceAuditResult>(buildSurfaceAuditScript('[data-testid="tea-invite-landing-card"]'));
          assert.ok(audit.checkedControls >= 4, `[${scheme}][${vp.w}x${vp.h}] expected >= 4 interactive controls`);
          assert.deepEqual(audit.clipped, [], `[${scheme}][${vp.w}x${vp.h}] landing clipped: ${JSON.stringify(audit.clipped)}`);
          assert.deepEqual(audit.occluded, [], `[${scheme}][${vp.w}x${vp.h}] landing occluded: ${JSON.stringify(audit.occluded)}`);
          assert.deepEqual(audit.pinkViolations, [], `[${scheme}][${vp.w}x${vp.h}] landing pink: ${JSON.stringify(audit.pinkViolations)}`);
          assert.deepEqual(audit.forbiddenTextHits, [], `[${scheme}][${vp.w}x${vp.h}] landing awkward copy: ${JSON.stringify(audit.forbiddenTextHits)}`);

          // Unfocused window freezes orbit & avatar pulse animations
          const frozenAnim = await browser.eval<string>(`(() => {
            document.documentElement.setAttribute("data-app-focused", "false");
            const anim = getComputedStyle(document.querySelector(".orbit-ring.r1")).animationName;
            document.documentElement.setAttribute("data-app-focused", "true");
            return anim;
          })()`);
          assert.equal(frozenAnim, "none", `[${scheme}][${vp.w}x${vp.h}] orbit animation must pause when blurred`);
        }
      }

      // P1-1 regression: trailing-slash `/tea/invite/:token/` MUST also load pure-white animated WebP avatar (naturalWidth > 0)
      const trailingLandingUrl = `${base}/tea/invite/${encodeURIComponent(token)}/#k=trailingSlashKey`;
      await browser.setColorScheme("light");
      await browser.setViewport(1280, 800, false);
      await browser.navigate(trailingLandingUrl);
      await browser.waitUntil<boolean>(
        `(() => {
          const img = document.querySelector("#btn-avatar-pulse img");
          return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
        })()`,
        "trailing-slash /tea/invite/:token/ landing avatar loaded with naturalWidth > 0",
      );

      assert.deepEqual(browser.pageErrors, [], `Landing page errors: ${JSON.stringify(browser.pageErrors)}`);
      assert.deepEqual(browser.consoleErrors, [], `Landing console errors: ${JSON.stringify(browser.consoleErrors)}`);
    } finally {
      await browser?.close();
      await relay.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
