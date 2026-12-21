/**
 * Permanent real Headless Chrome CDP UI acceptance suite for Track 7:
 * 5-IM Official QR Quick-Connect (WeChat, Feishu/Lark, QQ, WeCom, DingTalk),
 * live bridge status badges, pairing code box, expired rescan action, manual
 * credential mode switch, and Light/Dark + Wide/Narrow 0-clipping / 0-occlusion gate.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 50;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 15;
const RM_RETRY_DELAY_MS = 100;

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
  private exitPromise: Promise<void>;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, exitPromise: Promise<void>, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.exitPromise = exitPromise;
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
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-social-5im-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--mute-audio",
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
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitPromise = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.once("error", () => resolve());
    });

    const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        reject(new Error(`Chrome did not expose DevTools endpoint within ${CHROME_BOOT_TIMEOUT_MS}ms:\n${buf}`));
      }, CHROME_BOOT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolve(m[1]!);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}):\n${buf}`));
      });
    });

    const httpBase = wsBrowserUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    let pageWsUrl: string | null = null;
    const deadline = Date.now() + 8_000;
    while (!pageWsUrl && Date.now() < deadline) {
      try {
        const res = await fetch(`${httpBase}/json/list`);
        const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? null;
      } catch {
        // retry
      }
      if (!pageWsUrl) await new Promise((r) => setTimeout(r, 60));
    }
    if (!pageWsUrl) {
      try { proc.kill("SIGKILL"); } catch {}
      throw new Error("Unable to locate DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const session = new HeadlessCdpSession(proc, exitPromise, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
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
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`Boolean(${predicateExpr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const domPreview = await this.evalJson<string>(`(document.body?.innerText || '').slice(0, 400)`).catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)}, body=${JSON.stringify(domPreview)})`,
    );
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch {}
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch {}
    try { this.proc.kill("SIGTERM"); } catch {}
    const killTimer = setTimeout(() => {
      try { this.proc.kill("SIGKILL"); } catch {}
    }, CHROME_CLOSE_GRACE_MS);
    await this.exitPromise;
    clearTimeout(killTimer);
    fs.rmSync(this.userDataDir, {
      recursive: true,
      force: true,
      maxRetries: RM_MAX_RETRIES,
      retryDelay: RM_RETRY_DELAY_MS,
    });
  }
}

describe("Track 7 Real Chrome Acceptance: 5-IM Official QR UI, Live Badges, Manual Switch, Light/Dark 0-Clip/0-Occlusion", () => {
  test("AssistantSocialAccountsSpace displays 扫码接入 for all 5 IM platforms (including QQ), renders real QR images, live badges, pairing box, and passes Light/Dark geometry checks", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AssistantSocialAccountsSpace } from "./src/components/AssistantInlineWorkspace";
      import { assistantConfigStore } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { DEMO_URL } from "./src/lib/mock";
      import type { AssistantConfigView, AssistantConnectorConfig } from "@herdr-pocket/protocol";

      settingsStore.set({ server: DEMO_URL });

      function seedConfig(connectors: AssistantConnectorConfig[]) {
        const cfg: AssistantConfigView = {
          rev: 1,
          name: "小羊",
          providers: [],
          models: [],
          voice: { provider: null, key: { set: false, hint: null, from: null } },
          executionMode: "model",
          autoFailover: true,
          connectors,
          edited: false,
          warnings: [],
        };
        assistantConfigStore.set({ config: cfg, loaded: true, loading: false, error: null });
      }

      seedConfig([]);

      function HarnessApp() {
        useEffect(() => {
          (window as any).__socialHarness = {
            setTheme: (theme: "light" | "dark") => {
              document.documentElement.setAttribute("data-theme", theme);
            },
            seedConnectors: (connectors: AssistantConnectorConfig[]) => seedConfig(connectors),
          };
        }, []);

        return (
          <ToastProvider>
            <div
              style={{
                width: "100vw",
                minHeight: "100vh",
                padding: 16,
                boxSizing: "border-box",
                background: "var(--surface)",
              }}
            >
              <div style={{ maxWidth: 460, margin: "0 auto" }}>
                <AssistantSocialAccountsSpace />
              </div>
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__track7_social_5im_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "track7-social-5im-harness",
      resolveId(id) {
        if (id === "/__track7_social_5im_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__track7_social_5im_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Social 5-IM QR Acceptance</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__track7_social_5im_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track7_social_5im_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-social-5im-"));
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        configFile: false,
        plugins: [react(), virtualPlugin],
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: {
            "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
          },
        },
        server: {
          host: "127.0.0.1",
          port,
          strictPort: true,
        },
        logLevel: "silent",
      });
      await vite.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1280, 800);
      await cdp.goto(`http://127.0.0.1:${port}/__track7_social_5im_harness.html`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`);

      // 1. All 5 official IM platforms (including QQ!) must show "扫码接入"
      const platformRightTexts = await cdp.evalJson<Record<string, string>>(`(() => {
        const out = {};
        for (const id of ["wechat", "feishu", "qq", "wecom", "dingtalk"]) {
          const el = document.querySelector('[data-testid="social-platform-' + id + '"]');
          out[id] = el ? (el.querySelector('.v3-social-platform-right')?.textContent || '').trim() : 'MISSING';
        }
        return out;
      })()`);
      assert.deepEqual(platformRightTexts, {
        wechat: "扫码接入",
        feishu: "扫码接入",
        qq: "扫码接入",
        wecom: "扫码接入",
        dingtalk: "扫码接入",
      });

      // 2. Click QQ, WeChat, Feishu -> verify QR image renders, manual toggle works, and back returns cleanly
      for (const platform of ["qq", "wechat", "feishu", "wecom", "dingtalk"] as const) {
        await cdp.evalJson(`document.querySelector('[data-testid="social-platform-${platform}"]')?.click()`);
        await cdp.waitFor(`document.querySelector('[data-testid="social-qr-provision-stage"] img')?.complete === true`);
        const qrImg = await cdp.evalJson<{ src: string; width: number; height: number }>(`(() => {
          const img = document.querySelector('[data-testid="social-qr-provision-stage"] img');
          const r = img?.getBoundingClientRect();
          return { src: img?.getAttribute('src') || '', width: r?.width || 0, height: r?.height || 0 };
        })()`);
        assert.ok(qrImg.src.startsWith("data:image/png;base64,"), `${platform} must render local data:image/png QR`);
        assert.ok(qrImg.width >= 160 && qrImg.height >= 160, `${platform} QR dimensions too small: ${qrImg.width}x${qrImg.height}`);

        // Switch to manual credential form and back to QR
        await cdp.evalJson(`document.querySelector('[data-testid="social-mode-manual"]')?.click()`);
        await cdp.waitFor(`document.querySelector('[data-testid="social-account-inline-form"]') !== null`);
        await cdp.evalJson(`document.querySelector('[data-testid="social-mode-qr"]')?.click()`);
        await cdp.waitFor(`document.querySelector('[data-testid="social-qr-provision-stage"] img') !== null`);

        // Return to list
        await cdp.evalJson(`document.querySelector('[data-testid="social-detail-back"]')?.click()`);
        await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`);
      }

      // 3. Seed all 5 live status states across platforms (expired / needs_pairing / failed / connected+ownerPaired / needs_credentials)
      await cdp.evalJson(`window.__socialHarness.seedConnectors([
        { id: "c_wx", kind: "wechat", role: "im", label: "微信", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/", liveState: "expired", liveError: "微信登录态已过期（-14），请重新扫码接入", ownerPaired: true },
        { id: "c_qq", kind: "qq", role: "im", label: "QQ", enabled: true, endpoint: "qq://bot/102998877", liveState: "needs_pairing", ownerPaired: false, pairingCode: "HP-QQ4299" },
        { id: "c_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, endpoint: "feishu://feishu/cli_1", liveState: "connected", ownerPaired: true, botName: "小羊助理" },
        { id: "c_wc", kind: "wecom", role: "im", label: "企业微信", enabled: true, endpoint: "wecom://bot/wc1", liveState: "failed", liveError: "企业微信密钥已失效，请重新扫码接入" },
        { id: "c_wx_ok", kind: "wechat", role: "im", label: "微信主号", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/", liveState: "connected", ownerPaired: true }
      ])`);

      // Verify overview list displays all live badges including connected+ownerPaired & failed rescan CTA
      const overviewText = await cdp.evalJson<string>(`document.body.innerText`);
      assert.match(overviewText, /已过期需重扫/);
      assert.match(overviewText, /待认主/);
      assert.match(overviewText, /长连接在线 · 已认主/);
      assert.match(overviewText, /长轮询在线 · 已认主/);
      assert.match(overviewText, /连接异常/);
      await cdp.waitFor(`document.querySelector('[data-testid="social-overview-rescan-wecom"]') !== null`);

      // Open QQ detail -> verify pairing box + copy button + badge
      await cdp.evalJson(`document.querySelector('[data-testid="social-platform-qq"]')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-pairing-box"]') !== null`);
      const qqDetailText = await cdp.evalJson<string>(`document.querySelector('[data-testid="social-platform-detail"]').innerText`);
      assert.match(qqDetailText, /HP-QQ4299/);
      assert.match(qqDetailText, /待认主/);
      assert.match(qqDetailText, /复制/);

      // Check Light & Dark themes across wide (1280x800) and narrow (420x780) viewports: 0 clip & 0 occlusion
      for (const theme of ["light", "dark"] as const) {
        await cdp.evalJson(`window.__socialHarness.setTheme('${theme}')`);
        for (const [w, h] of [[1280, 800], [420, 780]] as const) {
          await cdp.setViewport(w, h);
          const geo = await cdp.evalJson<{ clipped: string[]; occluded: string[] }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const clipped = [];
            const occluded = [];
            const btns = Array.from(document.querySelectorAll('[data-testid="social-platform-detail"] button'));
            for (const btn of btns) {
              const r = btn.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < -0.5 || r.right > vw + 0.5) {
                clipped.push((btn.textContent || btn.getAttribute('aria-label') || 'btn').trim());
                continue;
              }
              if (r.top >= 0 && r.bottom <= vh) {
                const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
                const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
                const hit = document.elementFromPoint(cx, cy);
                if (!hit || (hit !== btn && !btn.contains(hit))) {
                  occluded.push((btn.textContent || btn.getAttribute('aria-label') || 'btn').trim());
                }
              }
            }
            return { clipped, occluded };
          })()`);
          assert.deepEqual(geo.clipped, [], `Zero clipped buttons in ${theme} @ ${w}x${h}`);
          assert.deepEqual(geo.occluded, [], `Zero occluded buttons in ${theme} @ ${w}x${h}`);
        }
      }

      // Open WeChat detail -> verify expired rescan button exists
      await cdp.evalJson(`document.querySelector('[data-testid="social-detail-back"]')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-platform-wechat"]') !== null`);
      await cdp.evalJson(`document.querySelector('[data-testid="social-platform-wechat"]')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-rescan-expired-btn"]') !== null`);

      // 4. #502 Legacy beta.1 WeChat upgrade guard: needs_credentials & undefined liveState NEVER show green "已启用"
      await cdp.evalJson(`document.querySelector('[data-testid="social-detail-back"]')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`);
      await cdp.evalJson(`window.__socialHarness.seedConnectors([
        { id: "c_wx_legacy", kind: "wechat", role: "im", label: "旧微信", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/", liveState: "needs_credentials", liveError: "尚未保存微信机器人凭证，请重新扫码接入。" },
        { id: "c_wx_nolive", kind: "wechat", role: "im", label: "无状态微信", enabled: true }
      ])`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-overview-rescan-wechat"]') !== null`);
      const legacyOverview = await cdp.evalJson<string>(`document.body.innerText`);
      assert.match(legacyOverview, /需补全密钥/);
      assert.match(legacyOverview, /待重扫接入/);
      assert.match(legacyOverview, /重新扫码接入/);
      assert.equal(legacyOverview.includes("已启用"), false, "legacy unsealed WeChat must NEVER render green 已启用");

      // Enter WeChat detail -> rescan CTA is directly clickable
      await cdp.evalJson(`document.querySelector('[data-testid="social-overview-rescan-wechat"]')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="social-rescan-btn"]') !== null`);

      assert.deepEqual(cdp.pageErrors, [], `Zero uncaught page errors: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `Zero console errors: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) {
        try {
          (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        } catch {}
        await vite.close();
      }
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: RM_MAX_RETRIES,
        retryDelay: RM_RETRY_DELAY_MS,
      });
    }
  });
});
