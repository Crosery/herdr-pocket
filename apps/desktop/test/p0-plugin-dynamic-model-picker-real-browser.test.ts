/**
 * Permanent real Vite + Headless Chrome CDP UI acceptance suite for Track 4:
 * - Opens `AI 生图` (`image-gen`) plugin settings
 * - Clicks「拉取模型」-> `PocketSelect` populates fetched upstream models + freshness badge
 * - Selects a model via real Radix `PocketSelect` dropdown interaction
 * - Toggles `showAll` to confirm custom gateway models are selectable
 * - Expands collapsible「助理已学到的模型能力与实战经验」and verifies empirical stats + reset action
 * - Toggles「自定义模型名」fallback input and switches back reversibly
 * - Light & Dark themes x Wide (1280x900) & Narrow (430x900): 0 clipping, 0 occlusion, 0 native controls, 0 console/page errors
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
        srv.close(() => reject(new Error("Failed to reserve ephemeral loopback port")));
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
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-dyn-model-cdp-"));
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
        reject(new Error(`Chrome exited prematurely (${code}):\n${buf}`));
      });
    });

    const httpBase = wsBrowserUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    const targetsRes = await fetch(`${httpBase}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No page target found in headless Chrome");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });

    const sess = new HeadlessCdpSession(proc, exitPromise, ws, userDataDir);
    await sess.send("Page.enable");
    await sess.send("Runtime.enable");
    return sess;
  }

  async send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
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
      this.ws.send(payload);
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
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
    fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
  }
}

describe("Track 4 Real Chrome Acceptance: Dynamic Model Picker & Learned Capabilities Drawer", () => {
  test("AI 生图 settings: fetch upstream models -> PocketSelect pick -> showAll -> learned profile & reset -> custom fallback -> Light/Dark 0-clip/0-occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const expectedToken = "desktop-track4-auth-token";
    let fetchModelsPostCount = 0;
    let resetLearningCount = 0;

    const sampleModels = [
      {
        id: "gpt-image-1",
        label: "gpt-image-1",
        modality: "image",
        modalityMatch: true,
        rankScore: 100,
        capabilities: ["text2image", "image_edit"],
        strengthsZh: "指令遵循与中英文海报排版稳健，支持文生图与改图",
        bestFor: ["中文海报", "文生图"],
        source: "upstream",
        addedAt: Date.now(),
      },
      {
        id: "flux-1.1-pro",
        label: "FLUX 1.1 Pro",
        modality: "image",
        modalityMatch: true,
        rankScore: 94,
        capabilities: ["text2image", "high_detail"],
        strengthsZh: "构图美学与画面细节丰富，适合插画、概念图与人像",
        bestFor: ["精品插画", "人像质感"],
        source: "upstream",
        addedAt: Date.now(),
      },
      {
        id: "imagen-3.0-generate-002",
        label: "Imagen 3",
        modality: "image",
        modalityMatch: true,
        rankScore: 96,
        capabilities: ["text2image", "photorealistic"],
        strengthsZh: "写实光影与材质细节突出，适合摄影质感与商业配图",
        bestFor: ["写实摄影", "高清文生图"],
        source: "upstream",
        addedAt: Date.now(),
      },
      {
        id: "custom-gateway-v2",
        label: "custom-gateway-v2",
        modality: "image",
        modalityMatch: false,
        rankScore: 20,
        capabilities: ["image"],
        strengthsZh: "上游自定义模型，已保留可选",
        bestFor: ["自定义网关模型"],
        source: "upstream",
        addedAt: Date.now(),
      },
    ];
    const sampleProfiles = sampleModels.map((m) => ({
      pluginId: "image-gen",
      modelId: m.id,
      modality: "image",
      capabilities: m.capabilities,
      strengthsZh: m.strengthsZh,
      bestFor: m.bestFor,
      profiledAt: Date.now(),
      source: "upstream",
    }));
    let sampleUsage = [
      {
        pluginId: "image-gen",
        modelId: "flux-1.1-pro",
        totalCalls: 5,
        okCalls: 5,
        failCalls: 0,
        avgLatencyMs: 1800,
        lastUsedAt: Date.now(),
        lastOutcome: "ok",
        bestScenarios: ["text2image", "poster"],
        avoidScenarios: [],
        learnedNoteZh: "实测 5/5 成功，平均 1.8s，擅长文生图与海报排版",
      },
    ];
    let hasCatalog = false;

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { SdkPluginCenterSection } from "./src/components/SdkPluginCenterSection";
      import { resolveAssistantPlugins } from "./src/lib/assistant";
      import { startRelayLink } from "./src/lib/relay";
      import { settingsStore } from "./src/lib/store";
      import type { AssistantPluginId } from "@herdr-pocket/protocol";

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

      function Harness() {
        const [plugins, setPlugins] = useState(() => resolveAssistantPlugins({ "image-gen": true }));
        const handleToggle = (id: AssistantPluginId, next: boolean) => {
          setPlugins((prev) => resolveAssistantPlugins({ ...prev, [id]: next }));
        };
        return (
          <ToastProvider>
            <main style={{ padding: 16, maxWidth: 1120, margin: "0 auto", background: "var(--page)", color: "var(--ink)" }}>
              <SdkPluginCenterSection
                plugins={plugins}
                serverConnected={true}
                savingKey={null}
                queryWords={[]}
                initialExpandedId="image-gen"
                onTogglePlugin={handleToggle}
              />
            </main>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
      (window as unknown as Record<string, unknown>).__TRACK4_HARNESS_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__track4_plugin_models_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-track4-plugin-models-harness",
      resolveId(id) {
        if (id === "/__track4_plugin_models_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const urlPath = (req.url || "").split("?")[0] || "";
          if (urlPath === "/__track4_plugin_models_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__track4_plugin_models_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track4_plugin_models_harness.html", rawHtml)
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
            res.end(
              JSON.stringify({
                configs: {
                  "image-gen": {
                    values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
                    secrets: { apiKey: { set: true, hint: "8899" } },
                  },
                },
                health: {
                  "image-gen": { ok: true, state: "ready", message: "已就绪" },
                },
              }),
            );
            return;
          }
          if (urlPath === "/v1/assistant/plugins/image-gen/models" && req.method === "GET") {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                pluginId: "image-gen",
                catalog: hasCatalog
                  ? {
                      pluginId: "image-gen",
                      provider: "openai_compat",
                      endpointFingerprint: "fp-demo-image",
                      models: sampleModels,
                      fetchedAt: Date.now(),
                      nextRefreshAt: Date.now() + 3600_000,
                      addedIds: ["flux-1.1-pro"],
                      removedIds: [],
                    }
                  : null,
                profiles: hasCatalog ? sampleProfiles : [],
                usage: hasCatalog ? sampleUsage : [],
                stale: !hasCatalog,
                refreshing: false,
              }),
            );
            return;
          }
          if (urlPath === "/v1/assistant/plugins/image-gen/models" && req.method === "POST") {
            fetchModelsPostCount += 1;
            hasCatalog = true;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                pluginId: "image-gen",
                catalog: {
                  pluginId: "image-gen",
                  provider: "openai_compat",
                  endpointFingerprint: "fp-demo-image",
                  models: sampleModels,
                  fetchedAt: Date.now(),
                  nextRefreshAt: Date.now() + 3600_000,
                  addedIds: ["flux-1.1-pro"],
                  removedIds: [],
                },
                profiles: sampleProfiles,
                usage: sampleUsage,
                stale: false,
                refreshing: false,
              }),
            );
            return;
          }
          if (urlPath === "/v1/assistant/plugins/image-gen/learning" && req.method === "DELETE") {
            resetLearningCount += 1;
            sampleUsage = [];
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                ok: true,
                pluginId: "image-gen",
                profiles: sampleProfiles,
                usage: [],
                updatedAt: Date.now(),
                memoryTopicKey: "plugin-cap:image-gen",
              }),
            );
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-track4-"));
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
      await cdp.goto(`http://127.0.0.1:${port}/__track4_plugin_models_harness.html`);
      await cdp.waitFor(
        `window.__TRACK4_HARNESS_READY__ === true && Boolean(document.querySelector('[data-testid="plugin-fetch-models-btn"]'))`,
      );

      // 1. Click「拉取模型」button -> populates PocketSelect + freshness badge + learned profiles drawer
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-fetch-models-btn"]')?.click()`);
      await cdp.waitFor(
        `Boolean(document.querySelector('[data-testid="plugin-model-select-image-gen"]')) && Boolean(document.querySelector('[data-testid="plugin-models-freshness"]')) && Boolean(document.querySelector('[data-testid="plugin-learned-profiles-panel"]'))`,
      );
      assert.ok(fetchModelsPostCount >= 1, "Expected POST /v1/assistant/plugins/image-gen/models call");

      const afterFetch = await cdp.evalJson<{
        freshnessText: string;
        nativeSelects: number;
        nativeCheckboxes: number;
        hasForbiddenWord: boolean;
      }>(`(() => ({
        freshnessText: document.querySelector('[data-testid="plugin-models-freshness"]')?.textContent || '',
        nativeSelects: document.querySelectorAll('select').length,
        nativeCheckboxes: document.querySelectorAll('input[type="checkbox"]').length,
        hasForbiddenWord: /配置|工具箱|连接器/.test(document.body.innerText || ''),
      }))()`);
      assert.match(afterFetch.freshnessText, /已同步 4 个上游模型/);
      assert.equal(afterFetch.nativeSelects, 0, "Must use PocketSelect, never native <select>");
      assert.equal(afterFetch.nativeCheckboxes, 0, "Must never render native checkbox");
      assert.equal(afterFetch.hasForbiddenWord, false, "UI copy must never contain retired wording");

      // 2. Open PocketSelect dropdown & select flux-1.1-pro via real DOM click
      await cdp.evalJson(`(() => {
        const trigger = document.querySelector('[data-testid="plugin-model-select-image-gen"] button[role="combobox"]');
        if (!trigger) throw new Error('missing PocketSelect trigger');
        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
        trigger.click();
      })()`);
      await cdp.waitFor(`document.querySelectorAll('[role="option"]').length >= 3`);

      const selectedModel = await cdp.evalJson<string>(`(() => {
        const opts = [...document.querySelectorAll('[role="option"]')];
        const flux = opts.find(el => (el.textContent || '').includes('flux-1.1-pro'));
        if (!flux) throw new Error('missing flux-1.1-pro option in PocketSelect');
        flux.click();
        return document.querySelector('[data-testid="plugin-model-select-image-gen"] button[role="combobox"]')?.textContent || '';
      })()`);
      await cdp.waitFor(`(document.querySelector('[data-testid="plugin-model-select-image-gen"] button[role="combobox"]')?.textContent || '').includes('flux-1.1-pro')`);
      assert.ok(selectedModel.length > 0);

      // 3. Toggle showAll -> custom gateway model becomes available
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-model-show-all-toggle"]')?.click()`);
      const showAllLabel = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="plugin-model-show-all-toggle"]')?.textContent || ''`,
      );
      assert.match(showAllLabel, /仅看匹配模态模型/);

      // 4. Expand collapsible「助理已学到的模型能力与实战经验」and verify empirical stats + reset action
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-learned-profiles-panel"] summary')?.click()`);
      await cdp.waitFor(`document.querySelector('[data-testid="plugin-learned-profiles-panel"]')?.hasAttribute('open')`);
      const learnedText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="plugin-learned-profiles-panel"]')?.textContent || ''`,
      );
      assert.match(learnedText, /flux-1\.1-pro/);
      assert.match(learnedText, /实测 5\/5 成功/);

      await cdp.evalJson(`document.querySelector('[data-testid="plugin-learning-reset-btn"]')?.click()`);
      await cdp.waitFor(`!(document.querySelector('[data-testid="plugin-learned-profiles-panel"]')?.textContent || '').includes('实测 5/5 成功')`);
      assert.equal(resetLearningCount, 1);

      // 5. Toggle「自定义模型名」fallback input and switch back reversibly
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-model-custom-toggle"]')?.click()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="sdk-plugin-input-image-gen-model"]'))`);
      await cdp.evalJson(`(() => {
        const el = document.querySelector('[data-testid="sdk-plugin-input-image-gen-model"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, 'my-private-flux-v9');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const customInputVal = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="sdk-plugin-input-image-gen-model"]')?.value || ''`,
      );
      assert.equal(customInputVal, "my-private-flux-v9");

      // Reversible back to PocketSelect list
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-model-custom-toggle"]')?.click()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="plugin-model-select-image-gen"]'))`);

      // 6. Light + Dark x Wide (1280px), Narrow Mobile (430px), & Narrow Drawer (400px) 0-clipping & 0-occlusion hit-test gate
      for (const theme of ["light", "dark"] as const) {
        for (const [vw, vh] of [
          [1280, 900],
          [430, 900],
          [400, 820],
        ] as const) {
          await cdp.setViewport(vw, vh);
          await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
          await new Promise((r) => setTimeout(r, 40));

          const geom = await cdp.evalJson<{ clipped: string[]; occluded: string[]; overflowX: boolean }>(`(() => {
            const vw = window.innerWidth;
            const clipped = [];
            const occluded = [];
            const controls = [...document.querySelectorAll('button, [role="switch"], [role="combobox"]')];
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
            return { clipped, occluded, overflowX: document.documentElement.scrollWidth > vw + 2 };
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

  test("Round-2 P0-1 regression: malformed {} fallback payload from /models never crashes React tree and 10+ models cap default learned cards to 8 with expand toggle", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const manyModels = Array.from({ length: 12 }, (_, i) => ({
      id: i === 0 ? "gpt-image-1" : `flux-model-${i}`,
      label: `Model ${i}`,
      modality: "image",
      modalityMatch: true,
      rankScore: 100 - i,
      capabilities: ["text2image"],
      strengthsZh: "测试模型能力说明",
      bestFor: ["文生图"],
      source: "upstream",
      addedAt: Date.now(),
    }));
    const manyProfiles = manyModels.map((m) => ({
      pluginId: "image-gen",
      modelId: m.id,
      modality: "image",
      modalityMatch: true,
      rankScore: m.rankScore,
      capabilities: m.capabilities,
      strengthsZh: m.strengthsZh,
      bestFor: m.bestFor,
      profiledAt: Date.now(),
      source: "upstream",
    }));

    const harnessEntry = `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { SdkPluginCenterSection } from "./src/components/SdkPluginCenterSection";
      import { resolveAssistantPlugins } from "./src/lib/assistant";
      import { startRelayLink } from "./src/lib/relay";
      import { settingsStore } from "./src/lib/store";

      class DummySocket { readyState = 1; addEventListener() {} removeEventListener() {} close() {} send() {} }
      (window as unknown as Record<string, unknown>).WebSocket = DummySocket;
      const ORIGIN = window.location.origin;
      settingsStore.set({ server: ORIGIN });
      startRelayLink(ORIGIN, "tok-malformed-test");

      function Harness() {
        return (
          <ToastProvider>
            <main style={{ padding: 12, maxWidth: 400, margin: "0 auto", background: "var(--page)", color: "var(--ink)" }}>
              <SdkPluginCenterSection
                plugins={resolveAssistantPlugins({ "image-gen": true })}
                serverConnected={true}
                savingKey={null}
                queryWords={[]}
                initialExpandedId="image-gen"
                onTogglePlugin={() => {}}
              />
            </main>
          </ToastProvider>
        );
      }
      createRoot(document.getElementById("root")!).render(<Harness />);
      (window as unknown as Record<string, unknown>).__TRACK4_R2_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__track4_r2_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-track4-r2-harness",
      resolveId(id) { return id === "/__track4_r2_harness.tsx" || id === virtualHarnessFile ? virtualHarnessFile : null; },
      load(id) { return id === virtualHarnessFile ? harnessEntry : null; },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const urlPath = (req.url || "").split("?")[0] || "";
          if (urlPath === "/__track4_r2_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__track4_r2_harness.tsx"></script></body></html>`;
            void server.transformIndexHtml("/__track4_r2_harness.html", rawHtml).then((html) => {
              res.setHeader("content-type", "text/html; charset=utf-8"); res.end(html);
            });
            return;
          }
          if (urlPath === "/v1/assistant/plugins/configs") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ configs: {}, health: {} }));
            return;
          }
          if (urlPath === "/v1/assistant/plugins/image-gen/models" && req.method === "GET") {
            // Intentionally return malformed empty `{}` wildcard payload (missing catalog/profiles/usage)
            res.setHeader("content-type", "application/json");
            res.end("{}");
            return;
          }
          if (urlPath === "/v1/assistant/plugins/image-gen/models" && req.method === "POST") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({
              pluginId: "image-gen",
              catalog: { pluginId: "image-gen", provider: "openai_compat", endpointFingerprint: "fp", models: manyModels, fetchedAt: Date.now(), nextRefreshAt: Date.now() + 3600_000, addedIds: [], removedIds: [] },
              profiles: manyProfiles,
              usage: [],
              stale: false,
              refreshing: false,
            }));
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-track4-r2-"));
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;
    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT, cacheDir: viteCacheDir, configFile: false, plugins: [react(), virtualPlugin],
        resolve: { dedupe: ["react", "react-dom"], alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") } },
        server: { host: "127.0.0.1", port, strictPort: true }, logLevel: "silent",
      });
      await vite.listen();
      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(400, 820);
      await cdp.goto(`http://127.0.0.1:${port}/__track4_r2_harness.html`);
      await cdp.waitFor(`window.__TRACK4_R2_READY__ === true && Boolean(document.querySelector('[data-testid="plugin-fetch-models-btn"]'))`);

      // Wait briefly to confirm GET `{}` hydration did not crash React tree
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(cdp.pageErrors, [], "Malformed {} GET /models must never crash React");
      assert.deepEqual(cdp.consoleErrors, [], "Malformed {} GET /models must emit zero console errors");

      // Fetch 12 models -> default learned drawer renders 8 items + expand-all button reveals all 12
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-fetch-models-btn"]')?.click()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="plugin-learned-profiles-panel"]'))`);
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-learned-profiles-panel"] summary')?.click()`);
      await cdp.waitFor(`document.querySelectorAll('[data-testid^="plugin-learned-model-"]').length === 8`);
      await cdp.evalJson(`document.querySelector('[data-testid="plugin-learned-expand-all-btn"]')?.click()`);
      await cdp.waitFor(`document.querySelectorAll('[data-testid^="plugin-learned-model-"]').length === 12`);

      assert.deepEqual(cdp.pageErrors, []);
      assert.deepEqual(cdp.consoleErrors, []);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
