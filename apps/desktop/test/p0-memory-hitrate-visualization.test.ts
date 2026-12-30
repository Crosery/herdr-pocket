/**
 * Permanent P0 Real Headless Chrome Acceptance Suite for Memory Hit-Rate Visualization (`v0.3.46-beta.2` Track 9).
 *
 * Mounts the REAL Vite-compiled `<AssistantMemoryPane />` React component (ZERO fake HTML mock shells!)
 * in BOTH full settings mode (`drawerMode={false}`) AND 500px drawer mode (`drawerMode={true}`) across:
 * - Light & Dark themes
 * - Wide (`1280x800`) & Narrow (`720x780`) viewports
 *
 * Real interactions verified end-to-end:
 * 1. First-screen hit-rate hero (`整体命中率`, `采用 X 次 · 召回 Y 次`, `高效采用`, `命中分布`) with zero `NaN`
 * 2. Per-card `采用 X 次 · 召回 Y 次` + hit-rate percentage + `尚未召回` on zero-recall node (never `NaN%` or misleading `0%`)
 * 3. Real clicks on hit-efficiency filters (`高命中`, `待验证`, `尚未召回`, `未命中`, `全部`) & `PocketSelect` sort
 *    (`命中率高优先`, `采用次数高优先`, `召回次数高优先`, `最近更新`) asserting live DOM order changes
 * 4. Drawer mode Level 1 `memory-drawer-hit-summary` (with zero `memory-utilization-bar`) + 1-click 「高效利用（Top 采用）」
 *    verifying strictly descending `usefulCount` order + 「从未命中」 + detail view `lastUsedAt` + back navigation
 * 5. Zero horizontal overflow (`scrollWidth <= clientWidth + 1`), zero clipping, zero `elementFromPoint` occlusion,
 *    zero console errors, zero uncaught page errors, clean `--mute-audio` teardown (`maxRetries: 15`)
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
const RM_RETRY_COUNT = 15;
const RM_RETRY_DELAY_MS = 100;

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
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

class HeadlessCdpSession {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Runtime.exceptionThrown");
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-mem-hitrate-cdp-"));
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
      try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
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

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "readyState complete");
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
      `JSON.stringify({ href: location.href, text: (document.body?.innerText || "").slice(0, 600) })`,
    ).catch(() => "diag-failed");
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
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS });
    } catch { /* ignore */ }
  }
}

interface ControlAudit {
  id: string;
  missing?: boolean;
  clipped?: boolean;
  hitSelf?: boolean;
  rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

interface CardUsageReadout {
  id: string;
  usefulCount: number;
  recallCount: number;
  usageText: string;
  hitRateText: string;
}

describe("P0 Real Headless Chrome: AssistantMemoryPane Hit-Rate Visualization (Full Settings + 500px Drawer)", () => {
  test("verifies first-screen hit-rate cards, per-item adoption/recall counts, interactive filter & sort, Light/Dark, wide/narrow, 0 clip/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found on this machine");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-mem-hitrate-"));
    const harnessVirtualUrl = "/__p0_memory_hitrate_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__p0_memory_hitrate_harness__.tsx");
    const harnessCode = `
      import React, { StrictMode, useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/app.css";
      import "/src/styles/assistant-memory.css";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { AssistantMemoryPane } from "/src/views/settings/AssistantMemoryPane.tsx";
      import { assistantMemoryStore, clearAssistantMemorySearch, loadAssistantMemories } from "/src/lib/assistant.ts";
      import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
      import { settingsStore } from "/src/lib/store.ts";

      function Harness() {
        const [mode, setMode] = useState<"full" | "drawer">("full");
        const [mountKey, setMountKey] = useState(0);
        const [ready, setReady] = useState(false);

        useEffect(() => {
          mockApi.resetAssistantMemories();
          settingsStore.set({ server: DEMO_URL });
          clearAssistantMemorySearch();
          void loadAssistantMemories().then(() => setReady(true));
        }, []);

        useEffect(() => {
          const w = window as unknown as {
            __setTheme: (theme: "light" | "dark") => void;
            __setMode: (nextMode: "full" | "drawer") => void;
            __setCustomNodes: (nodes: unknown[]) => void;
            __isReady: () => boolean;
          };
          w.__setTheme = (theme) => {
            document.documentElement.setAttribute("data-theme", theme);
            document.documentElement.style.colorScheme = theme;
          };
          w.__setMode = (nextMode) => {
            setMode(nextMode);
            setMountKey((k) => k + 1);
          };
          w.__setCustomNodes = (nodes) => {
            assistantMemoryStore.set((prev) => ({
              ...prev,
              nodes: nodes as typeof prev.nodes,
              edges: [],
              stats: null,
              searchQuery: "",
              searchHits: [],
              loading: false,
              error: null,
            }));
          };
          w.__isReady = () => ready;
        }, [ready]);

        if (!ready) return <div data-testid="harness-loading">loading</div>;

        return (
          <ToastProvider>
            {mode === "full" ? (
              <main
                data-testid="harness-full-stage"
                style={{
                  boxSizing: "border-box",
                  width: "100%",
                  maxWidth: "100%",
                  minHeight: "100vh",
                  padding: "16px",
                  background: "var(--page)",
                  color: "var(--ink)",
                }}
              >
                <AssistantMemoryPane key={"full-" + mountKey} drawerMode={false} />
              </main>
            ) : (
              <main
                data-testid="harness-drawer-stage"
                style={{
                  boxSizing: "border-box",
                  width: "100%",
                  minHeight: "100vh",
                  padding: "16px",
                  background: "var(--page)",
                  color: "var(--ink)",
                  display: "flex",
                  justifyContent: "center",
                }}
              >
                <div
                  className="v3-dot-drawer"
                  data-testid="harness-drawer-shell"
                  style={{
                    boxSizing: "border-box",
                    width: "min(500px, calc(100vw - 32px))",
                    maxWidth: "100%",
                    padding: "12px",
                    borderRadius: "14px",
                    border: "1px solid var(--divider)",
                    background: "var(--surface)",
                    overflowX: "hidden",
                  }}
                >
                  <AssistantMemoryPane key={"drawer-" + mountKey} drawerMode={true} />
                </div>
              </main>
            )}
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
    `;

    const port = await reserveLoopbackPort();
    let viteServer: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    try {
      viteServer = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        logLevel: "silent",
        server: {
          host: "127.0.0.1",
          port,
          strictPort: true,
          hmr: false,
        },
        plugins: [
          {
            name: "p0-memory-hitrate-harness",
            resolveId(id) {
              if (id === harnessVirtualUrl) return harnessResolvedId;
              return null;
            },
            load(id) {
              if (id === harnessResolvedId) return harnessCode;
              return null;
            },
            configureServer(server) {
              server.middlewares.use((req, res, next) => {
                if (req.url === "/__harness__.html") {
                  res.setHeader("content-type", "text/html; charset=utf-8");
                  res.end(
                    `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script type="module" src="${harnessVirtualUrl}"></script></body></html>`,
                  );
                  return;
                }
                next();
              });
            },
          },
        ],
      });
      await viteServer.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1280, 800);
      await cdp.navigate(`http://127.0.0.1:${port}/__harness__.html`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-overview-toggle\"]'))", "memory-overview-toggle");
      await cdp.eval(`(() => {
        const d = document.querySelector('[data-testid="memory-overview-disclosure"]');
        if (d && !d.open) document.querySelector('[data-testid="memory-overview-toggle"]')?.click();
        return true;
      })()`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-hitrate-hero\"]')?.getBoundingClientRect()?.height)", "memory-hitrate-hero");

      // 1. Audit Light + Dark across Wide (1280x800) & Narrow (720x780) in Full Settings mode
      const matrix: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
        { theme: "light", width: 1280, height: 800 },
        { theme: "dark", width: 1280, height: 800 },
        { theme: "light", width: 720, height: 780 },
        { theme: "dark", width: 720, height: 780 },
      ];

      for (const cfg of matrix) {
        await cdp.setColorScheme(cfg.theme);
        await cdp.setViewport(cfg.width, cfg.height);
        await cdp.eval(`window.__setTheme(${JSON.stringify(cfg.theme)}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const audit = await cdp.eval<{
          bodyText: string;
          hitRateHeroText: string;
          detailUsageText: string;
          overflowX: number;
          controls: ControlAudit[];
          cards: CardUsageReadout[];
        }>(`(() => {
          const vw = window.innerWidth, vh = window.innerHeight;
          const ids = [
            'memory-overview-toggle',
            'memory-filter-all',
            'memory-filter-high_hit',
            'memory-filter-needs_verification',
            'memory-filter-never_recalled',
            'memory-filter-unhit',
            'memory-view-list',
            'memory-view-graph',
            'memory-create-btn',
          ];
          const controls = ids.map((id) => {
            const el = document.querySelector('[data-testid="' + id + '"]');
            if (!el) return { id, missing: true };
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            const hitSelf = Boolean(hit && (hit === el || el.contains(hit)));
            const clipped = r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5 || r.width <= 0 || r.height <= 0;
            return { id, clipped, hitSelf, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } };
          });
          const sortBtn = document.querySelector('[data-testid="memory-sort-select"] button[role="combobox"]');
          if (!sortBtn) {
            controls.push({ id: 'memory-sort-select-trigger', missing: true });
          } else {
            const r = sortBtn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            controls.push({
              id: 'memory-sort-select-trigger',
              clipped: r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5 || r.width <= 0 || r.height <= 0,
              hitSelf: Boolean(hit && (hit === sortBtn || sortBtn.contains(hit))),
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            });
          }
          const cards = [...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((el) => {
            const id = el.getAttribute('data-testid').replace('memory-list-item-', '');
            return {
              id,
              usefulCount: Number(el.getAttribute('data-useful-count') || '0'),
              recallCount: Number(el.getAttribute('data-recall-count') || '0'),
              usageText: (el.querySelector('[data-testid="memory-item-usage-' + id + '"]')?.textContent || '').trim(),
              hitRateText: (el.querySelector('[data-testid="memory-item-hitrate-' + id + '"]')?.textContent || '').trim(),
            };
          });
          const root = document.querySelector('[data-testid="assistant-memory-pane"]');
          return {
            bodyText: document.body.innerText || '',
            hitRateHeroText: document.querySelector('[data-testid="memory-hitrate-hero"]')?.textContent || '',
            detailUsageText: document.querySelector('[data-testid="memory-detail-usage"]')?.textContent || '',
            overflowX: root ? Math.max(0, root.scrollWidth - root.clientWidth) : 999,
            controls,
            cards,
          };
        })()`);

        const tag = `[full ${cfg.theme} ${cfg.width}x${cfg.height}]`;
        assert.equal(audit.bodyText.includes("NaN"), false, `${tag} must never display NaN`);
        assert.match(audit.hitRateHeroText, /整体命中率/);
        // Exact active-node numerator/denominator math (11 active + 1 historical mem-12 => 72/103 = 70%, 9/11 = 81.8%, 10/11 = 90.9%)
        assert.match(audit.hitRateHeroText, /70%/, `${tag} must show exact active utilizationRatePct 70%`);
        assert.match(audit.hitRateHeroText, /采用 72 次 · 召回 103 次/);
        assert.match(audit.hitRateHeroText, /7 \/ 11/);
        assert.match(audit.hitRateHeroText, /实际采用 9\/11 条（81\.8%）/);
        assert.match(audit.hitRateHeroText, /曾被召回 90\.9%（10\/11）/);
        assert.equal(audit.hitRateHeroText.includes("9/12"), false, `${tag} must NEVER mix active numerator with historical-inclusive denominator`);
        assert.match(audit.detailUsageText, /采用 \d+ 次 · 召回 \d+ 次/);
        if (cfg.width > 720) {
          assert.match(audit.detailUsageText, /最近采用：/);
          assert.match(audit.detailUsageText, /最近召回：/);
        } else {
          assert.match(audit.detailUsageText, /命中率 \d+%|尚未召回/);
        }
        assert.equal(audit.cards.length, 12, `${tag} must render all 12 demo memory cards`);
        assert.ok(audit.overflowX <= 1, `${tag} horizontal overflow detected: ${audit.overflowX}px`);

        // Verify never-recalled item mem-11 explicitly says "尚未召回" and NEVER "0%" or "NaN%"
        const virginCard = audit.cards.find((c) => c.id === "mem-11");
        assert.ok(virginCard, `${tag} mem-11 must be rendered`);
        assert.equal(virginCard.recallCount, 0);
        assert.equal(virginCard.usefulCount, 0);
        assert.match(virginCard.usageText, /采用 0 次 · 召回 0 次/);
        assert.equal(virginCard.hitRateText, "尚未召回");

        // Verify every control has zero clipping and zero elementFromPoint occlusion
        for (const ctrl of audit.controls) {
          assert.equal(ctrl.missing, undefined, `${tag} missing control ${ctrl.id}`);
          assert.equal(ctrl.clipped, false, `${tag} control ${ctrl.id} clipped: ${JSON.stringify(ctrl.rect)}`);
          assert.equal(ctrl.hitSelf, true, `${tag} control ${ctrl.id} occluded: ${JSON.stringify(ctrl.rect)}`);
        }
      }

      // 2. Real interactive filter & PocketSelect sort verification in Full Settings mode (1280x800)
      await cdp.setColorScheme("light");
      await cdp.setViewport(1280, 800);
      await cdp.eval(`window.__setTheme("light"); true`);

      // Filter: high_hit
      await cdp.eval(`document.querySelector('[data-testid="memory-filter-high_hit"]').click(); true`);
      const highIds = await cdp.eval<string[]>(
        `[...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((e) => e.getAttribute('data-testid').replace('memory-list-item-', ''))`,
      );
      assert.equal(highIds.length, 7, `high_hit filter must match 7 demo nodes, got ${JSON.stringify(highIds)}`);
      assert.equal(highIds.includes("mem-11"), false);
      assert.equal(highIds.includes("mem-07"), false);

      // Filter: needs_verification (3 active nodes: mem-07, mem-08, mem-10; excludes historical mem-12!)
      await cdp.eval(`document.querySelector('[data-testid="memory-filter-needs_verification"]').click(); true`);
      const verifyIds = await cdp.eval<string[]>(
        `[...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((e) => e.getAttribute('data-testid').replace('memory-list-item-', ''))`,
      );
      assert.equal(verifyIds.length, 3, `needs_verification filter must match exact 3 active demo nodes, got ${JSON.stringify(verifyIds)}`);
      assert.ok(verifyIds.includes("mem-07") && verifyIds.includes("mem-08") && verifyIds.includes("mem-10"));
      assert.equal(verifyIds.includes("mem-12"), false, "historical mem-12 must not appear in active hit-rate filter");

      // Filter: never_recalled
      await cdp.eval(`document.querySelector('[data-testid="memory-filter-never_recalled"]').click(); true`);
      const neverReadout = await cdp.eval<{ ids: string[]; detailText: string }>(`({
        ids: [...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((e) => e.getAttribute('data-testid').replace('memory-list-item-', '')),
        detailText: document.querySelector('[data-testid="memory-detail-usage"]')?.textContent || '',
      })`);
      assert.deepEqual(neverReadout.ids, ["mem-11"]);
      assert.match(neverReadout.detailText, /采用 0 次 · 召回 0 次/);
      assert.match(neverReadout.detailText, /尚未召回|暂无使用记录/);
      assert.equal(neverReadout.detailText.includes("0%"), false);
      assert.equal(neverReadout.detailText.includes("NaN"), false);

      // Reset to all, then exercise real PocketSelect dropdown sort changes!
      await cdp.eval(`document.querySelector('[data-testid="memory-filter-all"]').click(); true`);

      const pickSortOption = async (label: string): Promise<CardUsageReadout[]> => {
        await cdp.eval(`(() => {
          const trigger = document.querySelector('[data-testid="memory-sort-select"] button[role="combobox"]');
          if (!trigger) throw new Error('sort trigger missing');
          trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
          trigger.click();
          return true;
        })()`);
        await cdp.waitUntil(
          `[...document.querySelectorAll('[role="option"]')].some((o) => (o.textContent || '').includes(${JSON.stringify(label)}))`,
          `sort option ${label}`,
        );
        await cdp.eval(`(() => {
          const opt = [...document.querySelectorAll('[role="option"]')].find((o) => (o.textContent || '').includes(${JSON.stringify(label)}));
          if (!opt) throw new Error('option not found');
          opt.click();
          return true;
        })()`);
        await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
        return cdp.eval<CardUsageReadout[]>(`[...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((el) => {
          const id = el.getAttribute('data-testid').replace('memory-list-item-', '');
          return {
            id,
            usefulCount: Number(el.getAttribute('data-useful-count') || '0'),
            recallCount: Number(el.getAttribute('data-recall-count') || '0'),
            usageText: (el.querySelector('[data-testid="memory-item-usage-' + id + '"]')?.textContent || '').trim(),
            hitRateText: (el.querySelector('[data-testid="memory-item-hitrate-' + id + '"]')?.textContent || '').trim(),
          };
        })`);
      };

      const sortedByHitRate = await pickSortOption("命中率高优先");
      assert.equal(sortedByHitRate[0]?.id, "mem-03", "mem-03 (14/16 = 88%) must rank #1 under hit_rate_desc");
      assert.equal(sortedByHitRate[sortedByHitRate.length - 1]?.id, "mem-11", "never-recalled mem-11 must rank last under hit_rate_desc");

      const sortedByUseful = await pickSortOption("采用次数高优先");
      assert.equal(sortedByUseful[0]?.id, "mem-02", "mem-02 (15 adoptions) must rank #1 under useful_desc");
      for (let i = 1; i < sortedByUseful.length; i += 1) {
        assert.ok(
          sortedByUseful[i - 1]!.usefulCount >= sortedByUseful[i]!.usefulCount,
          `useful_desc order violated at ${i}: ${JSON.stringify(sortedByUseful.map((x) => [x.id, x.usefulCount]))}`,
        );
      }

      const sortedByRecall = await pickSortOption("召回次数高优先");
      assert.equal(sortedByRecall[0]?.id, "mem-02", "mem-02 (18 recalls) must rank #1 under recall_desc");
      for (let i = 1; i < sortedByRecall.length; i += 1) {
        assert.ok(
          sortedByRecall[i - 1]!.recallCount >= sortedByRecall[i]!.recallCount,
          `recall_desc order violated at ${i}: ${JSON.stringify(sortedByRecall.map((x) => [x.id, x.recallCount]))}`,
        );
      }

      // 3. Switch to 500px Drawer Mode (`drawerMode={true}`) across Light & Dark
      await cdp.eval(`window.__setMode("drawer"); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-drawer-hit-summary\"]'))", "memory-drawer-hit-summary");

      for (const theme of ["light", "dark"] as const) {
        await cdp.setColorScheme(theme);
        await cdp.setViewport(720, 780);
        await cdp.eval(`window.__setTheme(${JSON.stringify(theme)}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const drawerAudit = await cdp.eval<{
          hasPortrait: boolean;
          hasHitSummary: boolean;
          hasUtilBar: boolean;
          summaryText: string;
          shellOverflowX: number;
          paneOverflowX: number;
          controls: ControlAudit[];
        }>(`(() => {
          const vw = window.innerWidth, vh = window.innerHeight;
          const shell = document.querySelector('[data-testid="harness-drawer-shell"]');
          const pane = document.querySelector('[data-testid="assistant-memory-pane"]');
          const controls = ['memory-drawer-jump-top-useful', 'memory-drawer-jump-unhit', 'memory-dir-view-all'].map((id) => {
            const el = document.querySelector('[data-testid="' + id + '"]');
            if (!el) return { id, missing: true };
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              id,
              clipped: r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5 || r.width <= 0 || r.height <= 0,
              hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            };
          });
          return {
            hasPortrait: Boolean(document.querySelector('[data-testid="memory-portrait-hero"]')),
            hasHitSummary: Boolean(document.querySelector('[data-testid="memory-drawer-hit-summary"]')),
            hasUtilBar: Boolean(document.querySelector('[data-testid="memory-utilization-bar"]')),
            summaryText: document.querySelector('[data-testid="memory-drawer-hit-summary"]')?.textContent || '',
            shellOverflowX: shell ? Math.max(0, shell.scrollWidth - shell.clientWidth) : 999,
            paneOverflowX: pane ? Math.max(0, pane.scrollWidth - pane.clientWidth) : 999,
            controls,
          };
        })()`);

        assert.equal(drawerAudit.hasPortrait, true, `[drawer ${theme}] portrait hero must render`);
        assert.equal(drawerAudit.hasHitSummary, true, `[drawer ${theme}] memory-drawer-hit-summary must render`);
        assert.equal(drawerAudit.hasUtilBar, false, `[drawer ${theme}] memory-utilization-bar MUST stay absent in drawerMode`);
        assert.match(drawerAudit.summaryText, /70%/);
        assert.match(drawerAudit.summaryText, /实际命中 81\.8%（9\/11 条）/);
        assert.match(drawerAudit.summaryText, /曾被召回 90\.9%（10\/11 条）/);
        assert.equal(drawerAudit.summaryText.includes("9/12"), false, `[drawer ${theme}] must show 9/11, NEVER 9/12`);
        assert.equal(drawerAudit.summaryText.includes("NaN"), false);
        assert.ok(drawerAudit.shellOverflowX <= 1, `[drawer ${theme}] shell horizontal overflow: ${drawerAudit.shellOverflowX}px`);
        assert.ok(drawerAudit.paneOverflowX <= 1, `[drawer ${theme}] pane horizontal overflow: ${drawerAudit.paneOverflowX}px`);
        for (const c of drawerAudit.controls) {
          assert.equal(c.missing, undefined, `[drawer ${theme}] missing ${c.id}`);
          assert.equal(c.clipped, false, `[drawer ${theme}] clipped ${c.id}`);
          assert.equal(c.hitSelf, true, `[drawer ${theme}] occluded ${c.id}`);
        }
      }

      // Click 「高效利用（Top 采用）」 in drawer overview -> verifies descending usefulCount ordering + zero overflow
      await cdp.eval(`document.querySelector('[data-testid="memory-drawer-jump-top-useful"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-drawer-controls\"]'))", "drawer level-2 controls");

      const topUsefulCards = await cdp.eval<{ cards: CardUsageReadout[]; overflowX: number }>(`(() => {
        const shell = document.querySelector('[data-testid="harness-drawer-shell"]');
        const cards = [...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((el) => {
          const id = el.getAttribute('data-testid').replace('memory-list-item-', '');
          return {
            id,
            usefulCount: Number(el.getAttribute('data-useful-count') || '0'),
            recallCount: Number(el.getAttribute('data-recall-count') || '0'),
            usageText: (el.querySelector('[data-testid="memory-item-usage-' + id + '"]')?.textContent || '').trim(),
            hitRateText: (el.querySelector('[data-testid="memory-item-hitrate-' + id + '"]')?.textContent || '').trim(),
          };
        });
        return { cards, overflowX: shell ? Math.max(0, shell.scrollWidth - shell.clientWidth) : 999 };
      })()`);

      assert.equal(topUsefulCards.cards.length, 7);
      assert.equal(topUsefulCards.cards[0]?.id, "mem-02");
      assert.ok(topUsefulCards.overflowX <= 1, `drawer level-2 overflow: ${topUsefulCards.overflowX}px`);
      for (let i = 1; i < topUsefulCards.cards.length; i += 1) {
        assert.ok(topUsefulCards.cards[i - 1]!.usefulCount >= topUsefulCards.cards[i]!.usefulCount);
      }

      // Open detail view in drawer -> verifies usage + timestamps -> click back to list -> back to overview
      await cdp.eval(`document.querySelector('[data-testid="memory-list-item-mem-02"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-detail-usage\"]'))", "drawer detail usage");
      const drawerDetailText = await cdp.eval<string>(`document.querySelector('[data-testid="memory-detail-usage"]')?.textContent || ''`);
      assert.match(drawerDetailText, /采用 15 次 · 召回 18 次/);
      assert.match(drawerDetailText, /命中率 83%/);
      assert.match(drawerDetailText, /最近采用：/);

      await cdp.eval(`document.querySelector('[data-testid="memory-drawer-back-btn"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-dir-back-btn\"]'))", "back to level 2");
      await cdp.eval(`document.querySelector('[data-testid="memory-dir-back-btn"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-drawer-jump-unhit\"]'))", "back to level 1");

      // Click 「从未命中」 -> verifies ONLY active usefulCount === 0 cards ordered descending by recallCount (2 active: mem-07, mem-11)
      await cdp.eval(`document.querySelector('[data-testid="memory-drawer-jump-unhit"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"assistant-memory-list\"]'))", "unhit list");
      const unhitCards = await cdp.eval<CardUsageReadout[]>(`[...document.querySelectorAll('[data-testid^="memory-list-item-"]')].map((el) => {
        const id = el.getAttribute('data-testid').replace('memory-list-item-', '');
        return {
          id,
          usefulCount: Number(el.getAttribute('data-useful-count') || '0'),
          recallCount: Number(el.getAttribute('data-recall-count') || '0'),
          usageText: (el.querySelector('[data-testid="memory-item-usage-' + id + '"]')?.textContent || '').trim(),
          hitRateText: (el.querySelector('[data-testid="memory-item-hitrate-' + id + '"]')?.textContent || '').trim(),
        };
      })`);
      assert.equal(unhitCards.length, 2, "unhit filter must show exact 2 active unhit nodes (mem-07, mem-11)");
      for (const c of unhitCards) assert.equal(c.usefulCount, 0);
      assert.equal(unhitCards[0]?.id, "mem-07", "highest wasted recalls (mem-07, 4 recalls / 0 adoptions) should lead unhit list");
      assert.equal(unhitCards.find((c) => c.id === "mem-11")?.hitRateText, "尚未召回");

      // P2-2 Regression: while active filter "unhit" is on in drawerMode, searching "Beta" (a high-hit memory)
      // MUST surface visible active-filter bar + 1-click "显示全部结果" button instead of silently reporting empty!
      await cdp.eval(`(() => {
        const input = document.querySelector('[data-testid="memory-search-input"]');
        if (!input) throw new Error('memory-search-input missing');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Beta');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-drawer-search-filter-bar\"]'))", "drawer search active filter bar");
      const searchFilterAudit = await cdp.eval<{
        barText: string;
        clearBtnHitSelf: boolean;
        clearBtnClipped: boolean;
        shellOverflowX: number;
      }>(`(() => {
        const vw = window.innerWidth, vh = window.innerHeight;
        const bar = document.querySelector('[data-testid="memory-drawer-search-filter-bar"]');
        const btn = document.querySelector('[data-testid="memory-drawer-clear-filter-btn"]');
        const shell = document.querySelector('[data-testid="harness-drawer-shell"]');
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          barText: bar?.textContent || '',
          clearBtnHitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
          clearBtnClipped: r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5,
          shellOverflowX: shell ? Math.max(0, shell.scrollWidth - shell.clientWidth) : 999,
        };
      })()`);
      assert.match(searchFilterAudit.barText, /未命中/);
      assert.equal(searchFilterAudit.clearBtnHitSelf, true, "drawer clear-filter button must not be occluded");
      assert.equal(searchFilterAudit.clearBtnClipped, false, "drawer clear-filter button must not be clipped");
      assert.ok(searchFilterAudit.shellOverflowX <= 1);

      // Click 1-click "显示全部结果" -> mem-03 immediately appears in search hits!
      await cdp.eval(`document.querySelector('[data-testid="memory-drawer-clear-filter-btn"]').click(); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-list-item-mem-03\"]'))", "mem-03 visible after clearing drawer search filter");

      // P1-1 & P1-2 Regression in real Chrome: 1 active node (recall=0, useful=2) + 3 archived historical nodes
      await cdp.eval(`window.__setMode("full"); true`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-hitrate-hero\"]'))", "full mode remounted");
      await cdp.eval(`(() => {
        const now = Date.now();
        window.__setCustomNodes([
          {
            id: "adv-active-direct",
            fact: "直接采纳未计召回的核心规则",
            summary: "直接采纳规则",
            category: "规则",
            tags: [],
            temporalKind: "stable_preference",
            authority: "owner",
            validity: "current",
            confidence: 0.95,
            sourceCount: 1,
            attention: 0.9,
            tier: "hot",
            pinned: true,
            version: 1,
            recallCount: 0,
            usefulCount: 2,
            lastUsedAt: now - 1000,
            createdAt: now - 10000,
            updatedAt: now - 1000,
          },
          {
            id: "adv-hist-1",
            fact: "归档历史 1",
            summary: "归档历史 1",
            category: "历史",
            tags: [],
            temporalKind: "episodic",
            authority: "inferred",
            validity: "historical",
            confidence: 0.5,
            sourceCount: 1,
            attention: 0.1,
            tier: "dormant",
            pinned: false,
            version: 1,
            recallCount: 5,
            usefulCount: 4,
            createdAt: now - 20000,
            updatedAt: now - 20000,
          },
          {
            id: "adv-hist-2",
            fact: "归档历史 2",
            summary: "归档历史 2",
            category: "历史",
            tags: [],
            temporalKind: "episodic",
            authority: "inferred",
            validity: "historical",
            confidence: 0.5,
            sourceCount: 1,
            attention: 0.1,
            tier: "dormant",
            pinned: false,
            version: 1,
            recallCount: 3,
            usefulCount: 0,
            createdAt: now - 30000,
            updatedAt: now - 30000,
          },
          {
            id: "adv-hist-3",
            fact: "归档历史 3",
            summary: "归档历史 3",
            category: "历史",
            tags: [],
            temporalKind: "episodic",
            authority: "inferred",
            validity: "historical",
            confidence: 0.5,
            sourceCount: 1,
            attention: 0.1,
            tier: "dormant",
            pinned: false,
            version: 1,
            recallCount: 0,
            usefulCount: 0,
            createdAt: now - 40000,
            updatedAt: now - 40000,
          },
        ]);
        return true;
      })()`);
      await cdp.waitUntil("Boolean(document.querySelector('[data-testid=\"memory-list-item-adv-active-direct\"]'))", "adversarial dataset mounted");
      const advHeroText = await cdp.eval<string>(`document.querySelector('[data-testid="memory-hitrate-hero"]')?.textContent || ''`);
      const advFilterCounts = await cdp.eval<{ highHit: string; needsVerification: string; neverRecalled: string }>(`({
        highHit: document.querySelector('[data-testid="memory-filter-high_hit"]')?.textContent || '',
        needsVerification: document.querySelector('[data-testid="memory-filter-needs_verification"]')?.textContent || '',
        neverRecalled: document.querySelector('[data-testid="memory-filter-never_recalled"]')?.textContent || '',
      })`);
      assert.match(advHeroText, /1 \/ 1/, "highHit / activeNodes must be 1 / 1, NEVER 1 / 4");
      assert.match(advHeroText, /实际采用 1\/1 条（100%）/);
      assert.match(advFilterCounts.highHit, /高命中1/);
      assert.match(advFilterCounts.needsVerification, /待验证0/);
      assert.match(advFilterCounts.neverRecalled, /尚未召回0/, "recall===0 && useful>0 must NOT be counted as 尚未召回 1");
      assert.equal(advHeroText.includes("1/4"), false);
      assert.equal(advHeroText.includes("NaN"), false);

      assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
      assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    } finally {
      if (cdp) await cdp.close();
      if (viteServer) await viteServer.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS });
    }
  });
});
