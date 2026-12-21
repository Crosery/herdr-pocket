/**
 * Permanent real Vite + Headless Chrome CDP UI acceptance suite for Track 3:
 * - 15 Official Assistant Plugins grouped by 4 categories (创意媒体 / 信息与效率 / 研发与电脑 / 自动化)
 * - Dependency chip (`联动 AI 生图`), readiness badges, tool chips, PocketSwitch toggling
 * - Schema-driven parameter form (baseUrl, masked apiKey, model, 保存参数, 测试连接) using ONLY Pocket controls
 * - Inline chat media rendering: sticker (160-220px rounded tile + caption), image, svg diagram, video (`<video controls playsInline>`), audio (`<audio controls>`)
 * - Light & Dark themes + Wide (1280x900) & Narrow (430x900) 0-clipping & 0-occlusion hit-test gate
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-plugin-sdk-cdp-"));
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

describe("Track 3 Real Chrome Acceptance: 15-Plugin SDK Center, Schema Form & Inline Media Attachments", () => {
  test("renders 15 categorized plugins, dependency chips, schema form save+test, inline sticker/image/video/audio, and passes Light/Dark 0-clip/0-occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const sampleSvgUri =
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" rx="40" fill="#FFF5F8" stroke="#E11D6D" stroke-width="6"/><text x="128" y="138" text-anchor="middle" font-size="28" fill="#1F2937">OK</text></svg>`,
      );
    const samplePngUri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const sampleMp4Uri =
      "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMwbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHTbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABfm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT5zdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAEAAADAFA8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAHFIAAAAAAAAABhzdHRzAAAAAAAAAAEAAAACAAAEAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAACyQAAAAwAAAAUc3RjbwAAAAAAAAABAAADYAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDIAAAAIZnJlZQAAAt1tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAE2WIhAA7//7jq/gU1rqSa1ESALUAAAAIQZohbEN//uA=";
    const sampleWavUri =
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { SdkPluginCenterSection } from "./src/components/SdkPluginCenterSection";
      import { AssistantMediaAttachments } from "./src/components/AssistantMediaAttachments";
      import { assistantStore, resolveAssistantPlugins } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { DEMO_URL } from "./src/lib/mock";
      import type { AssistantItemAttachment, AssistantPluginId } from "@herdr-pocket/protocol";

      settingsStore.set({ server: DEMO_URL });

      const SAMPLE_ATTACHMENTS: AssistantItemAttachment[] = [
        {
          id: "med_sticker_01",
          kind: "sticker",
          name: "开心表情",
          caption: "收到啦！",
          mime: "image/svg+xml",
          size: 420,
          tags: ["开心", "小羊"],
          previewUrl: ${JSON.stringify(sampleSvgUri)},
        },
        {
          id: "med_img_01",
          kind: "image",
          name: "樱花插画",
          caption: "AI 生成插画",
          mime: "image/png",
          size: 1024,
          width: 1024,
          height: 1024,
          previewUrl: ${JSON.stringify(samplePngUri)},
        },
        {
          id: "med_svg_01",
          kind: "svg",
          name: "架构流程图",
          caption: "flowchart · 插件联动",
          mime: "image/svg+xml",
          size: 512,
          width: 480,
          height: 186,
          previewUrl: ${JSON.stringify(sampleSvgUri)},
        },
        {
          id: "med_vid_01",
          kind: "video",
          name: "日落短片.mp4",
          caption: "AI 生视频片段",
          mime: "video/mp4",
          size: 2048,
          durationSec: 6,
          previewUrl: ${JSON.stringify(sampleMp4Uri)},
        },
        {
          id: "med_aud_01",
          kind: "audio",
          name: "晨报语音播报",
          mime: "audio/wav",
          size: 1024,
          durationSec: 12,
          previewUrl: ${JSON.stringify(sampleWavUri)},
        },
      ];

      function Harness() {
        const asstSettings = assistantStore.use((s) => s.settings);
        const [plugins, setPlugins] = useState(() => resolveAssistantPlugins({ "sticker-studio": true }));

        const handleToggle = (id: AssistantPluginId, next: boolean) => {
          setPlugins((prev) => resolveAssistantPlugins({ ...prev, [id]: next }));
        };

        return (
          <ToastProvider>
            <main style={{ padding: 16, maxWidth: 1180, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20, background: "var(--page)", color: "var(--ink)" }}>
              <SdkPluginCenterSection
                plugins={plugins}
                pluginConfigs={asstSettings.pluginConfigs}
                serverConnected={true}
                savingKey={null}
                queryWords={[]}
                onTogglePlugin={handleToggle}
              />
              <section data-testid="media-preview-stage" style={{ padding: 12, borderRadius: 14, border: "1px solid var(--divider)", background: "var(--surface)" }}>
                <AssistantMediaAttachments
                  attachments={SAMPLE_ATTACHMENTS}
                  server={DEMO_URL}
                  includeImages={true}
                />
              </section>
            </main>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
      (window as unknown as Record<string, unknown>).__HARNESS_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__track3_plugin_sdk_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-plugin-sdk-ui-harness",
      resolveId(id) {
        if (id === "/__track3_plugin_sdk_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__track3_plugin_sdk_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__track3_plugin_sdk_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track3_plugin_sdk_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-plugin-sdk-"));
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
        server: { host: "127.0.0.1", port, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1280, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__track3_plugin_sdk_harness.html`);
      await cdp.waitFor("window.__HARNESS_READY__ === true && document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");

      // 1. Verify all 15 plugins, 4 category groups, dependency chip, tool badges, 0 native controls
      const initialAudit = await cdp.evalJson<{
        cardCount: number;
        groups: string[];
        stickerDepText: string;
        nativeSelects: number;
        nativeCheckboxes: number;
        hasForbiddenWord: boolean;
      }>(`(() => {
        const cards = [...document.querySelectorAll('[data-testid^="sdk-plugin-card-"]')];
        const groups = [...document.querySelectorAll('[data-testid^="sdk-plugin-group-"]')].map(el => el.getAttribute('data-testid'));
        const stickerCard = document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"]');
        return {
          cardCount: cards.length,
          groups,
          stickerDepText: stickerCard ? stickerCard.textContent || '' : '',
          nativeSelects: document.querySelectorAll('select').length,
          nativeCheckboxes: document.querySelectorAll('input[type="checkbox"]').length,
          hasForbiddenWord: /配置|工具箱|连接器/.test(document.body.innerText || ''),
        };
      })()`);

      assert.equal(initialAudit.cardCount, 15, "Expected all 15 official assistant plugins rendered");
      assert.deepEqual(initialAudit.groups, [
        "sdk-plugin-group-creative-media",
        "sdk-plugin-group-productivity-research",
        "sdk-plugin-group-dev-computer",
        "sdk-plugin-group-automation",
      ]);
      assert.match(initialAudit.stickerDepText, /联动 AI 生图/);
      assert.match(initialAudit.stickerDepText, /本地兜底就绪/);
      assert.equal(initialAudit.nativeSelects, 0, "Must use PocketSelect, never native <select>");
      assert.equal(initialAudit.nativeCheckboxes, 0, "Must use PocketSwitch/PocketCheckbox, never native checkbox");
      assert.equal(initialAudit.hasForbiddenWord, false, "UI copy must never contain retired wording");

      // 2. Real interaction: toggle image-gen switch ON, expand schema form, enter baseUrl + apiKey + save + test
      await cdp.evalJson(`(() => {
        const sw = document.querySelector('[data-testid="sdk-plugin-switch-image-gen"]');
        sw?.click();
        const btn = document.querySelector('[data-testid="sdk-plugin-params-btn-image-gen"]');
        btn?.click();
      })()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"sdk-plugin-form-image-gen\"]'))");

      const secretSentinel = "test-ui-demo-secret-7788";
      await cdp.evalJson(`(() => {
        const setVal = (sel, val) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('missing ' + sel);
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setVal('[data-testid="sdk-plugin-input-image-gen-baseUrl"]', 'https://api.example.com/v1');
        setVal('[data-testid="sdk-plugin-input-image-gen-apiKey"]', ${JSON.stringify(secretSentinel)});
        document.querySelector('[data-testid="sdk-plugin-save-btn-image-gen"]')?.click();
      })()`);

      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"sdk-plugin-test-result-image-gen\"]'))");
      const afterSave = await cdp.evalJson<{
        formText: string;
        bannerText: string;
        stickerCardText: string;
      }>(`(() => ({
        formText: document.querySelector('[data-testid="sdk-plugin-form-image-gen"]')?.textContent || '',
        bannerText: document.querySelector('[data-testid="sdk-plugin-test-result-image-gen"]')?.textContent || '',
        stickerCardText: document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"]')?.textContent || '',
      }))()`);

      assert.equal(afterSave.formText.includes(secretSentinel), false, "Plaintext secret must NEVER display after save");
      assert.match(afterSave.formText, /已封存.*7788/);
      assert.match(afterSave.bannerText, /就绪|通过/);
      assert.match(afterSave.stickerCardText, /已就绪/, "Enabling image-gen must transition sticker-studio to 已就绪");

      // P2-3: Click 清除密钥 button -> removes sealed secret badge
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-clear-secret-image-gen-apiKey"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"sdk-plugin-clear-secret-image-gen-apiKey\"]')");
      const afterClearText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="sdk-plugin-form-image-gen"]')?.textContent || ''`,
      );
      assert.equal(afterClearText.includes("已封存"), false, "Cleared secret must remove 已封存 badge");

      // 3. Verify inline media rendering (sticker 160-220px + caption, image, svg, <video controls playsInline>, <audio controls>)
      const mediaAudit = await cdp.evalJson<{
        stickerWidth: number;
        stickerCaption: string;
        hasImage: boolean;
        hasSvg: boolean;
        videoControls: boolean;
        videoPlaysInline: boolean;
        audioControls: boolean;
      }>(`(() => {
        const sticker = document.querySelector('[data-testid="media-sticker-med_sticker_01"]');
        const video = document.querySelector('[data-testid="media-video-med_vid_01"] video');
        const audio = document.querySelector('[data-testid="media-audio-med_aud_01"] audio');
        return {
          stickerWidth: sticker ? Math.round(sticker.getBoundingClientRect().width) : 0,
          stickerCaption: sticker ? (sticker.textContent || '') : '',
          hasImage: Boolean(document.querySelector('[data-testid="media-image-med_img_01"] img')),
          hasSvg: Boolean(document.querySelector('[data-testid="media-svg-med_svg_01"] img')),
          videoControls: Boolean(video && video.hasAttribute('controls')),
          videoPlaysInline: Boolean(video && video.hasAttribute('playsinline')),
          audioControls: Boolean(audio && audio.hasAttribute('controls')),
        };
      })()`);

      assert.ok(
        mediaAudit.stickerWidth >= 160 && mediaAudit.stickerWidth <= 220,
        `Sticker tile width must be 160-220px, got ${mediaAudit.stickerWidth}px`,
      );
      assert.match(mediaAudit.stickerCaption, /收到啦！/);
      assert.equal(mediaAudit.hasImage, true);
      assert.equal(mediaAudit.hasSvg, true);
      assert.equal(mediaAudit.videoControls, true);
      assert.equal(mediaAudit.videoPlaysInline, true);
      assert.equal(mediaAudit.audioControls, true);

      // 4. Light + Dark x Wide + Narrow 0-clipping & 0-occlusion hit-test gate
      for (const theme of ["light", "dark"] as const) {
        for (const [vw, vh] of [
          [1280, 900],
          [430, 900],
        ] as const) {
          await cdp.setViewport(vw, vh);
          await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
          await new Promise((r) => setTimeout(r, 40));

          const geom = await cdp.evalJson<{
            clipped: string[];
            occluded: string[];
            overflowX: boolean;
          }>(`(() => {
            const vw = window.innerWidth;
            const clipped = [];
            const occluded = [];
            const controls = [...document.querySelectorAll('button, [role="switch"]')];
            for (const el of controls) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < -1 || r.right > vw + 1) {
                clipped.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 32));
              }
              if (r.top >= 0 && r.bottom <= window.innerHeight) {
                const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
                const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
                const hit = document.elementFromPoint(cx, cy);
                if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                  occluded.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 32));
                }
              }
            }
            return {
              clipped,
              occluded,
              overflowX: document.documentElement.scrollWidth > vw + 2,
            };
          })()`);

          assert.deepEqual(geom.clipped, [], `Clipped controls in ${theme} ${vw}x${vh}`);
          assert.deepEqual(geom.occluded, [], `Occluded controls in ${theme} ${vw}x${vh}`);
          assert.equal(geom.overflowX, false, `Horizontal overflow in ${theme} ${vw}x${vh}`);
        }
      }

      assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });

  test("P0-2 SVG data-URI isolation, P2-2 error+retry & server-switch reset, P2-3 unsaved health hydration & P2-4 authenticated fetch without previewUrl", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const expectedToken = "desktop-r2-auth-token";
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="140"><rect width="220" height="140" rx="18" fill="#FFF5F8"/><text x="110" y="76" text-anchor="middle" font-size="20" fill="#1F2937">SAFE-SVG</text></svg>`;
    let retryMediaHits = 0;
    const seenAuthHeaders: string[] = [];

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { SdkPluginCenterSection } from "./src/components/SdkPluginCenterSection";
      import { AssistantMediaAttachments } from "./src/components/AssistantMediaAttachments";
      import { resolveAssistantPlugins } from "./src/lib/assistant";
      import { startRelayLink } from "./src/lib/relay";
      import { settingsStore } from "./src/lib/store";
      import type { AssistantItemAttachment } from "@herdr-pocket/protocol";

      // Prevent background WS reconnect noise while keeping real HTTP fetch + Bearer token auth intact.
      class DummySocket {
        readyState = 1;
        addEventListener() {}
        removeEventListener() {}
        close() {}
        send() {}
      }
      (window as unknown as Record<string, unknown>).WebSocket = DummySocket;

      const ORIGIN = window.location.origin;
      settingsStore.set({ server: ORIGIN });
      startRelayLink(ORIGIN, ${JSON.stringify(expectedToken)});

      const AUTH_ONLY_ATTACHMENTS: AssistantItemAttachment[] = [
        {
          id: "med_aaaaaaaaaaaaaaaaaaaaaaaa",
          kind: "sticker",
          name: "无预览贴纸",
          caption: "鉴权拉取贴纸",
          mime: "image/png",
          size: ${pngBytes.length},
          url: "/v1/assistant/media/med_aaaaaaaaaaaaaaaaaaaaaaaa",
        },
        {
          id: "med_bbbbbbbbbbbbbbbbbbbbbbbb",
          kind: "svg",
          name: "矢量图表",
          caption: "安全隔离 SVG",
          mime: "image/svg+xml",
          size: ${Buffer.byteLength(svgText, "utf8")},
          url: "/v1/assistant/media/med_bbbbbbbbbbbbbbbbbbbbbbbb",
        },
        {
          id: "med_cccccccccccccccccccccccc",
          kind: "image",
          name: "首刷失败图",
          caption: "重试恢复图",
          mime: "image/png",
          size: ${pngBytes.length},
          url: "/v1/assistant/media/med_cccccccccccccccccccccccc",
        },
      ];

      function AuthHarness() {
        const [activeServer, setActiveServer] = useState(ORIGIN);
        const [plugins] = useState(() => resolveAssistantPlugins({ "video-gen": true, "sticker-studio": true }));
        return (
          <ToastProvider>
            <main style={{ padding: 16 }}>
              <button
                type="button"
                data-testid="switch-server-btn"
                onClick={() => setActiveServer("https://switched.example.com")}
              >
                切换服务器
              </button>
              <SdkPluginCenterSection
                plugins={plugins}
                serverConnected={true}
                savingKey={null}
                queryWords={[]}
                onTogglePlugin={() => {}}
              />
              <AssistantMediaAttachments
                attachments={AUTH_ONLY_ATTACHMENTS}
                server={activeServer}
                includeImages={true}
              />
            </main>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<AuthHarness />);
      (window as unknown as Record<string, unknown>).__AUTH_HARNESS_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__track3_auth_media_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-plugin-sdk-auth-media-harness",
      resolveId(id) {
        if (id === "/__track3_auth_media_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const urlPath = (req.url || "").split("?")[0] || "";
          if (urlPath === "/__track3_auth_media_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__track3_auth_media_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track3_auth_media_harness.html", rawHtml)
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
          if (urlPath === "/v1/assistant/plugins/configs") {
            res.setHeader("content-type", "application/json");
            // Intentionally return empty `configs` with unsaved plugin `health` to test P2-3 hydration
            res.end(
              JSON.stringify({
                configs: {},
                health: {
                  "video-gen": { ok: false, state: "error", message: "未填写接口凭据" },
                },
              }),
            );
            return;
          }
          if (urlPath.startsWith("/v1/assistant/media/")) {
            const authHeader = String(req.headers.authorization || "");
            seenAuthHeaders.push(authHeader);
            if (authHeader !== `Bearer ${expectedToken}`) {
              res.statusCode = 401;
              res.end("unauthorized");
              return;
            }
            if (urlPath.endsWith("med_aaaaaaaaaaaaaaaaaaaaaaaa")) {
              res.setHeader("content-type", "image/png");
              res.end(pngBytes);
              return;
            }
            if (urlPath.endsWith("med_bbbbbbbbbbbbbbbbbbbbbbbb")) {
              res.setHeader("content-type", "image/svg+xml");
              res.end(svgText);
              return;
            }
            if (urlPath.endsWith("med_cccccccccccccccccccccccc")) {
              retryMediaHits += 1;
              if (retryMediaHits === 1) {
                res.statusCode = 404;
                res.end("not found yet");
                return;
              }
              res.setHeader("content-type", "image/png");
              res.end(pngBytes);
              return;
            }
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-plugin-auth-"));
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
        server: { host: "127.0.0.1", port, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1280, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__track3_auth_media_harness.html`);
      await cdp.waitFor(
        "window.__AUTH_HARNESS_READY__ === true && Boolean(document.querySelector('[data-testid=\"media-sticker-med_aaaaaaaaaaaaaaaaaaaaaaaa\"] img')) && Boolean(document.querySelector('[data-testid=\"media-svg-med_bbbbbbbbbbbbbbbbbbbbbbbb\"] img')) && Boolean(document.querySelector('[data-testid=\"media-error-med_cccccccccccccccccccccccc\"]'))",
      );

      // Verify Bearer header was actually sent for all 3 auth-only media fetches
      assert.ok(seenAuthHeaders.length >= 3);
      assert.equal(seenAuthHeaders.every((h) => h === `Bearer ${expectedToken}`), true);

      const mediaCheck = await cdp.evalJson<{
        stickerSrc: string;
        svgSrc: string;
        videoGenCardText: string;
      }>(`(() => ({
        stickerSrc: document.querySelector('[data-testid="media-sticker-med_aaaaaaaaaaaaaaaaaaaaaaaa"] img')?.getAttribute('src') || '',
        svgSrc: document.querySelector('[data-testid="media-svg-med_bbbbbbbbbbbbbbbbbbbbbbbb"] img')?.getAttribute('src') || '',
        videoGenCardText: document.querySelector('[data-testid="sdk-plugin-card-video-gen"]')?.textContent || '',
      }))()`);

      // P2-4: PNG fetched with Bearer renders via blob:
      assert.match(mediaCheck.stickerSrc, /^blob:/);
      // P0-2: SVG MUST render via data:image/svg+xml;base64,... and NEVER blob:
      assert.match(mediaCheck.svgSrc, /^data:image\/svg\+xml;base64,/);
      assert.equal(mediaCheck.svgSrc.startsWith("blob:"), false, "SVG must NEVER be mounted as same-origin blob: URL");
      // P2-3: Unsaved plugin health from /configs hydrated on card
      assert.match(mediaCheck.videoGenCardText, /异常|待填写/);

      // P2-2: Click retry button on failed media -> recovers cleanly into real <img>
      await cdp.evalJson(`document.querySelector('[data-testid="media-retry-med_cccccccccccccccccccccccc"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"media-image-med_cccccccccccccccccccccccc\"] img'))");
      assert.equal(retryMediaHits, 2);

      // P2-2: Switching server resets previous server's cached resolved URLs cleanly
      await cdp.evalJson(`document.querySelector('[data-testid="switch-server-btn"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"media-sticker-med_aaaaaaaaaaaaaaaaaaaaaaaa\"] img')");

      assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
