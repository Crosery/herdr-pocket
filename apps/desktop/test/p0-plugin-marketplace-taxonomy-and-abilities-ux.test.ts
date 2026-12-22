/**
 * Permanent real Vite + Headless Chrome CDP acceptance suite for v0.3.46-beta.5:
 * 1. Extension Marketplace (`PluginsPane`):
 *    - Default `tab="all"` immediately exposes Assistant SDK plugins (`image-gen`, `video-gen`, `sticker-studio`, etc.)
 *    - Clean 3-audience separation (`小羊专属`, `智能体与小羊通用`, `消息推送与通知`, `智能体协同守护`)
 *    - Interactive audience filter pills accurately filter visible sections
 *    - De-jargonized collapsed cards hide raw snake_case tool names & `SDK v1` until `参数设置` / `查看详情` expands
 *    - 0 retired copy (`配置|工具箱|连接器`), 0 clipping, 0 occlusion (`elementFromPoint`), Light & Dark
 * 2. Assistant Profile Card + `能力` Drawer + Inline `plugins` Drawer (`AssistantDotCompanionCard` + `PureAssistantStage`):
 *    - `dot-browser-row < dot-teahouse-row < dot-plugins-row` DOM order preserved
 *    - `能力` drawer displays hero `小羊插件工具包` card + quick chips + grouped communication card + `定时与主动提醒`
 *    - Clicking `dot-plugins-row` or quick plugin chip opens inline `plugins` drawer in clean 1-column layout
 *      (`scrollWidth <= clientWidth`, 0 clipping, 0 occlusion) and clicking Back returns cleanly
 * 3. `image-19` Chat Stream Polish:
 *    - `sanitizeThinkingPreviewText` strips English internal channel prompt wrappers
 *    - `.asst-inline-anchor` displays `"Assistant"` with zero mid-word truncation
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
import {
  buildDeepSeekHeaderSummary,
  sanitizeThinkingPreviewText,
} from "../src/lib/compactTraceMode.ts";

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
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      } else if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-beta5-mkt-cdp-"));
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

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateJs: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evalJson<boolean>(`Boolean(${predicateJs})`)) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for: ${predicateJs} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch {}
    try { this.proc.kill("SIGTERM"); } catch {}
    await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS))]);
    try { this.proc.kill("SIGKILL"); } catch {}
    await this.exitPromise;
    for (let i = 0; i < RM_MAX_RETRIES; i += 1) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, RM_RETRY_DELAY_MS));
      }
    }
  }
}

describe("P0 Beta.5: Extension Marketplace Taxonomy, Assistant Abilities/Plugins Drawer & Chat Stream Polish", () => {
  test("sanitizeThinkingPreviewText strips internal English channel boilerplate while preserving real reasoning", () => {
    const mixed =
      "Private direct message received from QQ. Direct natural language reply.\n先检查两台电脑上运行中的会话进度";
    assert.equal(sanitizeThinkingPreviewText(mixed), "先检查两台电脑上运行中的会话进度");

    const pureBoilerplate =
      "Private direct message received from QQ. Direct natural language reply. Do not expose internal routing.";
    assert.equal(sanitizeThinkingPreviewText(pureBoilerplate), "");

    // P1-5: Streaming / truncated English prompt wrappers from real screenshot image-19 must also be stripped.
    assert.equal(
      sanitizeThinkingPreviewText("Private direct message received from QQ. Direct natural languag..."),
      "",
    );
    assert.equal(sanitizeThinkingPreviewText("Direct natural languag…"), "");
    assert.equal(
      sanitizeThinkingPreviewText("Private direct message received from QQ. Direct natural languag...\n先核对发布进度"),
      "先核对发布进度",
    );

    const groupBoilerplate = "Group message received from Feishu. 先整理群里的 3 条待办";
    assert.equal(sanitizeThinkingPreviewText(groupBoilerplate), "先整理群里的 3 条待办");

    const summary = buildDeepSeekHeaderSummary(
      {
        kind: "activity_group",
        id: "ag-qq-1",
        ts: 1,
        endTs: 2,
        tools: [],
        thoughts: [pureBoilerplate],
        notes: [],
        entries: [{ kind: "thinking", id: "t-1", text: pureBoilerplate, ts: 1 }],
        latestThought: pureBoilerplate,
        running: false,
        streamingThinking: false,
        failedCount: 0,
        headline: "已完成深度思考",
        detailLine: pureBoilerplate,
        series: [],
        defaultOpen: false,
        hasFollowingAssistant: true,
      },
      [{ id: "t-1", kind: "thinking", iconKind: "thinking", verb: "思考", summary: "", running: false, isError: false, ts: 1 }],
      false,
    );
    assert.equal(summary.snippet, "");
    assert.equal(summary.leadText, "思考过程");
  });

  test("Real Chrome: PluginsPane default tab=all shows 15 official plugins, clean audience separation, de-jargonized cards, and Assistant abilities/plugins drawer flow", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/theme-store.css";
      import "./src/styles/assistant-call.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { PluginsPane } from "./src/views/settings/PluginsPane";
      import { PureAssistantStage } from "./src/components/PureAssistantStage";
      import { AssistantInlineProseNotice } from "./src/components/AssistantInlineProseNotice";
      import { assistantConfigStore, assistantStore } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { installBuiltInPluginPack } from "./src/lib/extensions";

      class DummySocket {
        readyState = 1;
        addEventListener() {}
        removeEventListener() {}
        close() {}
        send() {}
      }
      (window as unknown as Record<string, unknown>).WebSocket = DummySocket;

      // Track real /v1/assistant/plugins/configs GET count & delayed async config save payload (P1-1, P1-4).
      let configsFetchCount = 0;
      let savedPluginPayloads: Array<{ id: string; body: unknown }> = [];
      let resolveDelayedConfigs: (() => void) | null = null;
      const origFetch = window.fetch.bind(window);
      (window as unknown as Record<string, unknown>).__BETA5_STATS__ = {
        getConfigsFetchCount: () => configsFetchCount,
        getSavedPayloads: () => savedPluginPayloads,
        enableDelayedConfigs: () => {
          (window as unknown as Record<string, unknown>).__DELAY_CFG__ = true;
        },
        releaseDelayedConfigs: () => {
          resolveDelayedConfigs?.();
          resolveDelayedConfigs = null;
        },
      };
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.includes("/v1/assistant/plugins/configs") && method === "GET") {
          configsFetchCount += 1;
          if ((window as unknown as Record<string, unknown>).__DELAY_CFG__) {
            await new Promise<void>((res) => {
              resolveDelayedConfigs = res;
            });
          }
          return new Response(
            JSON.stringify({
              configs: {
                "image-gen": {
                  values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
                  secrets: { apiKey: { set: true, hint: "9001" } },
                  health: { ok: true, state: "ready", message: "接口已就绪" },
                },
                "rss-radar": {
                  values: { defaultFeeds: "https://feeds.example.com/tech.xml", maxItemsPerFeed: 12 },
                  secrets: {},
                  health: { ok: true, state: "ready", message: "已订阅 RSS" },
                },
              },
              health: {
                "image-gen": { ok: true, state: "ready", message: "接口已就绪" },
                "rss-radar": { ok: true, state: "ready", message: "已订阅 RSS" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1/assistant/plugins/") && url.endsWith("/config") && (method === "POST" || method === "PUT")) {
          const tail = url.split("/v1/assistant/plugins/")[1] || "";
          const id = tail.split(/[/?#]/)[0] || "";
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          savedPluginPayloads.push({ id, body });
          return new Response(
            JSON.stringify({
              config: { values: body.values ?? {}, secrets: {} },
              health: { ok: true, state: "ready", message: "已保存" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("raw.githubusercontent.com") || url.includes("cdn.jsdelivr.net")) {
          return new Response(JSON.stringify({ schemaVersion: 1, themes: [], iconThemes: [], plugins: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/assistant/settings")) {
          return new Response(JSON.stringify(assistantStore.get().settings), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/assistant/")) {
          return new Response(JSON.stringify({ ok: true, prompts: [], items: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return origFetch(input, init);
      };

      settingsStore.set({
        server: "https://pocket.example.com",
        deviceId: "desktop-beta5-qa",
        experimental: { teaHouse: true },
      });
      assistantStore.set({
        loaded: true,
        ready: true,
        settings: {
          confirm: "never",
          teaHouseEnabled: true,
          plugins: {
            herdr: true,
            uniflo: true,
            "image-gen": true,
            "sticker-studio": true,
            "diagram-craft": true,
          },
          pluginConfigs: {
            "image-gen": {
              values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
              secrets: { apiKey: { set: true, hint: "9001" } },
              health: { ok: true, state: "ready", message: "接口已就绪" },
            },
          },
          webhooks: [],
        },
      });
      assistantConfigStore.set({
        config: {
          rev: 1,
          connectors: [
            { id: "wx-1", kind: "wechat", label: "微信", enabled: true, liveState: "connected" },
            { id: "qq-1", kind: "qq", label: "QQ", enabled: true, liveState: "connected" },
          ],
        },
      });
      // Seed realistic webhook push packs via real installBuiltInPluginPack API to assert strict separation from shared capability packs.
      for (const pack of [
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "feishu-group-bot",
          name: "Feishu Group Bot",
          nameZh: "飞书群机器人",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push assistant alerts to Feishu group chats.",
          descriptionZh: "推送进度与提醒到飞书工作群",
          tags: ["feishu", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "飞书群机器人",
            description: "推送重要进度到飞书群",
            urlPlaceholder: "https://hooks.example.com/feishu",
          },
        },
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "dingtalk-group-bot",
          name: "DingTalk Group Bot",
          nameZh: "钉钉群机器人",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push assistant alerts to DingTalk group chats.",
          descriptionZh: "推送关键结论到钉钉工作群",
          tags: ["dingtalk", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "钉钉群机器人",
            description: "推送重要结论到钉钉群",
            urlPlaceholder: "https://hooks.example.com/dingtalk",
          },
        },
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "bark-ios-push",
          name: "Bark iOS Push",
          nameZh: "Bark iOS 推送",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push urgent alerts to iPhone via Bark.",
          descriptionZh: "将紧急提醒即时推送到 iPhone",
          tags: ["bark", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "Bark iOS 推送",
            description: "即时推送到 iPhone",
            urlPlaceholder: "https://hooks.example.com/bark",
          },
        },
      ]) {
        installBuiltInPluginPack(pack, true);
      }

      function Beta5Harness() {
        const [view, setView] = useState<"marketplace" | "assistant" | "anchor">("marketplace");
        return (
          <ToastProvider>
            <div style={{ padding: 12, display: "flex", gap: 8, borderBottom: "1px solid var(--divider)" }}>
              <button type="button" data-testid="switch-marketplace" onClick={() => setView("marketplace")}>市场</button>
              <button type="button" data-testid="switch-assistant" onClick={() => setView("assistant")}>小羊舞台</button>
              <button type="button" data-testid="switch-anchor" onClick={() => setView("anchor")}>锚点检查</button>
            </div>
            {view === "marketplace" ? (
              <div style={{ padding: 16 }}>
                <PluginsPane embedded />
              </div>
            ) : view === "assistant" ? (
              <div style={{ height: 820, display: "flex", flexDirection: "column" }}>
                <PureAssistantStage />
              </div>
            ) : (
              <div style={{ padding: 12, width: 440, maxWidth: "100%", display: "flex", flexDirection: "column" }}>
                <AssistantInlineProseNotice
                  notice={{
                    id: "n-anchor-1",
                    kind: "alert",
                    title: "进展同步",
                    body: "刚核对完 [[anchor:a1]] 的状态，一切正常。",
                    ts: Date.now(),
                    anchors: [
                      {
                        id: "a1",
                        label: "Assistant",
                        status: "done",
                        targetKind: "agent",
                        targetId: "mac/hc:asst1",
                      },
                    ],
                  }}
                  onOpenAgent={() => undefined}
                  onOpenTask={() => undefined}
                />
              </div>
            )}
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Beta5Harness />);
      (window as unknown as Record<string, unknown>).__BETA5_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__beta5_marketplace_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-beta5-marketplace-harness",
      resolveId(id) {
        if (id === "/__beta5_marketplace_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__beta5_marketplace_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__beta5_marketplace_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__beta5_marketplace_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-beta5-"));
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
      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__beta5_marketplace_harness.html`);
      await cdp.waitFor("window.__BETA5_READY__ === true && document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");

      // 1. Default tab="all" audit: all 15 official plugins immediately visible, strict section separation, calm uniform rows & sleek search box
      const mktAudit = await cdp.evalJson<{
        totalSdkCards: number;
        assistantSectionCardIds: string[];
        sharedSectionCardIds: string[];
        sharedExtCardIds: string[];
        notifyExtCardIds: string[];
        hasRawToolChipCollapsed: boolean;
        hasSdkV1Collapsed: boolean;
        inlineFormsOpen: number;
        sdkCardPillBadges: number;
        hasForbiddenWord: boolean;
        hasAudienceFilter: boolean;
        hasSleekSearchBox: boolean;
      }>(`(() => {
        const asstSec = document.querySelector('[data-testid="mkt-section-assistant-sdk"]');
        const sharedSec = document.querySelector('[data-testid="mkt-section-shared"]');
        const notifySec = document.querySelector('[data-testid="mkt-section-notifications"]');
        const imageCardText = document.querySelector('[data-testid="sdk-plugin-card-image-gen"]')?.textContent || '';
        return {
          totalSdkCards: document.querySelectorAll('[data-testid^="sdk-plugin-card-"]').length,
          assistantSectionCardIds: [...(asstSec?.querySelectorAll('[data-testid^="sdk-plugin-card-"]') || [])].map(e => e.getAttribute('data-testid')),
          sharedSectionCardIds: [...(sharedSec?.querySelectorAll('[data-testid^="sdk-plugin-card-"]') || [])].map(e => e.getAttribute('data-testid')),
          sharedExtCardIds: [...(sharedSec?.querySelectorAll('[data-testid^="ext-plugin-card-"]') || [])].map(e => e.getAttribute('data-testid')),
          notifyExtCardIds: [...(notifySec?.querySelectorAll('[data-testid^="ext-plugin-card-"]') || [])].map(e => e.getAttribute('data-testid')),
          hasRawToolChipCollapsed: imageCardText.includes('image_generate'),
          hasSdkV1Collapsed: imageCardText.includes('SDK v1'),
          inlineFormsOpen: document.querySelectorAll('[data-testid^="sdk-plugin-form-"]').length,
          sdkCardPillBadges: document.querySelectorAll('[data-testid^="sdk-plugin-card-"] .pk-badge').length,
          hasForbiddenWord: /配置|工具箱|连接器/.test(document.body.innerText || ''),
          hasAudienceFilter: Boolean(document.querySelector('[data-testid="marketplace-audience-filter"]')),
          hasSleekSearchBox: Boolean(document.querySelector('[data-testid="marketplace-search-box"] svg') && document.querySelector('[data-testid="marketplace-search-input"]')),
        };
      })()`);

      assert.equal(mktAudit.totalSdkCards, 15, "All 15 official plugins must be visible immediately on default tab='all'");
      assert.equal(mktAudit.assistantSectionCardIds.length, 10, "Assistant-only section must render 10 assistant plugins");
      assert.equal(mktAudit.sharedSectionCardIds.length, 5, "Shared section must render 5 shared assistant plugins");
      assert.ok(mktAudit.assistantSectionCardIds.includes("sdk-plugin-card-image-gen"));
      assert.ok(mktAudit.assistantSectionCardIds.includes("sdk-plugin-card-video-gen"));
      assert.ok(mktAudit.assistantSectionCardIds.includes("sdk-plugin-card-sticker-studio"));
      assert.ok(mktAudit.sharedExtCardIds.includes("ext-plugin-card-computer-use"));
      assert.ok(mktAudit.sharedExtCardIds.includes("ext-plugin-card-action-chain"));
      assert.equal(mktAudit.sharedExtCardIds.includes("ext-plugin-card-feishu-group-bot"), false, "Webhook bots must NOT be mixed into shared capabilities");
      assert.deepEqual(
        mktAudit.notifyExtCardIds.sort(),
        ["ext-plugin-card-bark-ios-push", "ext-plugin-card-dingtalk-group-bot", "ext-plugin-card-feishu-group-bot"],
      );
      assert.equal(mktAudit.hasRawToolChipCollapsed, false, "Calm catalog row must hide raw snake_case tool names");
      assert.equal(mktAudit.hasSdkV1Collapsed, false, "Calm catalog row must hide SDK v1 technical pill");
      assert.equal(mktAudit.inlineFormsOpen, 0, "Catalog browse view must have ZERO inline expanded accordion forms");
      assert.equal(mktAudit.sdkCardPillBadges, 0, "Calm catalog rows must have ZERO colored pill badge pileup");
      assert.equal(mktAudit.hasForbiddenWord, false, "Marketplace copy must never emit retired wording");
      assert.equal(mktAudit.hasAudienceFilter, true);
      assert.equal(mktAudit.hasSleekSearchBox, true, "Marketplace must render unified sleek .pm-search-box with integrated search icon");

      // User preference guardrail: Audience filter MUST be minimal borderless underline text tabs (ZERO oval pill borders!)
      const mktTabStyle = await cdp.evalJson<{
        borderRadius: string;
        bg: string;
        topW: string;
        leftW: string;
        rightW: string;
        activeBottomW: string;
      }>(`(() => {
        const el = document.querySelector('[data-testid="marketplace-audience-all"]');
        const cs = el ? getComputedStyle(el) : null;
        return {
          borderRadius: cs?.borderRadius || '',
          bg: cs?.backgroundColor || '',
          topW: cs?.borderTopWidth || '',
          leftW: cs?.borderLeftWidth || '',
          rightW: cs?.borderRightWidth || '',
          activeBottomW: cs?.borderBottomWidth || '',
        };
      })()`);
      assert.equal(mktTabStyle.borderRadius, "0px", "Marketplace audience tabs must NOT be rounded pills");
      assert.equal(mktTabStyle.bg, "rgba(0, 0, 0, 0)", "Marketplace audience tabs must have transparent background");
      assert.equal(mktTabStyle.topW, "0px");
      assert.equal(mktTabStyle.leftW, "0px");
      assert.equal(mktTabStyle.rightW, "0px");
      assert.equal(mktTabStyle.activeBottomW, "2px", "Active audience tab must show 2px bottom underline");

      // P1-4: Mounting two SdkPluginCenterSection slices simultaneously must single-flight to exactly 1 configs request
      const initialFetchCount = await cdp.evalJson<number>(`window.__BETA5_STATS__.getConfigsFetchCount()`);
      assert.equal(initialFetchCount, 1, `Expected single-flight GET /v1/assistant/plugins/configs count=1, got ${initialFetchCount}`);

      // Clicking a plugin in Settings › Marketplace opens the Dedicated Full-Pane Detail Subpage (0 accordion holes!)
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-params-btn-sticker-studio"]')?.click()`);
      await cdp.waitFor("document.querySelector('[data-testid=\"sdk-plugin-detail-page\"]')?.getAttribute('data-plugin-detail') === 'sticker-studio'");
      const detailCheck = await cdp.evalJson<{
        catalogCardsVisible: number;
        hasBackBtn: boolean;
        hasDepJump: boolean;
        hasForbiddenWord: boolean;
      }>(`(() => ({
        catalogCardsVisible: document.querySelectorAll('[data-testid^="sdk-plugin-card-"]').length,
        hasBackBtn: Boolean(document.querySelector('[data-testid="sdk-plugin-detail-back"]')),
        hasDepJump: Boolean(document.querySelector('[data-testid="sdk-plugin-dep-jump-image-gen"]')),
        hasForbiddenWord: /配置|工具箱|连接器/.test(document.body.innerText || ''),
      }))()`);
      assert.equal(detailCheck.catalogCardsVisible, 0, "Dedicated detail subpage must replace catalog grid (zero accordion hole)");
      assert.equal(detailCheck.hasBackBtn, true, "Dedicated detail subpage must provide reversible back button");
      assert.equal(detailCheck.hasDepJump, true, "sticker-studio detail page must provide 1-click jump to image-gen");
      assert.equal(detailCheck.hasForbiddenWord, false, "Detail subpage copy must never emit retired wording");

      // 1-click dependency jump from sticker-studio -> image-gen dedicated detail subpage
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-dep-jump-image-gen"]')?.click()`);
      await cdp.waitFor("document.querySelector('[data-testid=\"sdk-plugin-detail-page\"]')?.getAttribute('data-plugin-detail') === 'image-gen'");
      const imageDetailCheck = await cdp.evalJson<{ toolsText: string; testBtnCount: number }>(`(() => ({
        toolsText: document.querySelector('[data-testid="sdk-plugin-tools-meta-image-gen"]')?.textContent || '',
        testBtnCount: [...document.querySelectorAll('[data-testid="sdk-plugin-detail-page"] button')].filter(b => (b.textContent || '').trim() === '测试连接').length,
      }))()`);
      assert.match(imageDetailCheck.toolsText, /image_generate/);
      assert.equal(imageDetailCheck.testBtnCount, 1, "Detail page must render exactly 1 测试连接 button (never duplicate in header + footer)");

      // Bidirectional reversibility: click Back returns cleanly to full 15-plugin catalog
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-detail-back"]')?.click()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");

      // P1-2: sticker-studio card must NOT duplicate "联动 AI 生图" and must stay identical height to neighbor row
      const stickerRowCheck = await cdp.evalJson<{ text: string; imgH: number; stickerH: number }>(`(() => {
        const img = document.querySelector('[data-testid="sdk-plugin-card-image-gen"]');
        const stk = document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"]');
        return {
          text: stk?.textContent || '',
          imgH: Math.round(img?.getBoundingClientRect().height || 0),
          stickerH: Math.round(stk?.getBoundingClientRect().height || 0),
        };
      })()`);
      assert.equal((stickerRowCheck.text.match(/联动 AI 生图/g) ?? []).length, 1, `Duplicate dep label in sticker-studio: ${stickerRowCheck.text}`);
      assert.ok(Math.abs(stickerRowCheck.imgH - stickerRowCheck.stickerH) <= 2, `Catalog rows must have uniform height: img=${stickerRowCheck.imgH}, sticker=${stickerRowCheck.stickerH}`);

      // Light+Dark x Wide+Narrow geometry & occlusion audit for PluginsPane
      for (const theme of ["light", "dark"] as const) {
        for (const [vw, vh] of [
          [1440, 900],
          [960, 780],
        ] as const) {
          await cdp.setViewport(vw, vh);
          await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
          await new Promise((r) => setTimeout(r, 30));
          const mktGeom = await cdp.evalJson<{ overflowX: boolean; clipped: string[]; occluded: string[] }>(`(() => {
            const clipped = [];
            const occluded = [];
            const controls = [...document.querySelectorAll('.mkt-audience-pill, .ext-mkt-tabs button')];
            for (const el of controls) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < -1 || r.right > window.innerWidth + 1) clipped.push((el.textContent || '').trim());
              if (r.top >= 0 && r.bottom <= window.innerHeight) {
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) occluded.push((el.textContent || '').trim());
              }
            }
            return {
              overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
              clipped,
              occluded,
            };
          })()`);
          assert.equal(mktGeom.overflowX, false, `PluginsPane must have 0 horizontal overflow (${theme} ${vw}x${vh})`);
          assert.deepEqual(mktGeom.clipped, [], `No clipped marketplace header controls (${theme} ${vw}x${vh})`);
          assert.deepEqual(mktGeom.occluded, [], `No occluded marketplace header controls (${theme} ${vw}x${vh})`);
        }
      }
      await cdp.setViewport(1440, 900);
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', 'light')`);

      // P1-4: Search non-plugin query hides ghost empty plugin headers on tab="all", clear button resets cleanly
      await cdp.evalJson(`(() => {
        const input = document.querySelector('[data-testid="marketplace-search-input"]');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'nonexistent-xyz-beta5');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"mkt-section-assistant-sdk\"]') && !document.querySelector('[data-testid=\"mkt-section-shared\"]') && Boolean(document.querySelector('[data-testid=\"marketplace-search-clear\"]'))");
      await cdp.evalJson(`document.querySelector('[data-testid="marketplace-search-clear"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"mkt-section-assistant-sdk\"]'))");

      // P1-4: Disabling an agent workflow switch hides it under tab="installed"
      await cdp.evalJson(`document.querySelector('[data-testid="agent-workflow-plugins"] [role="switch"]')?.click()`);
      await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find(b => b.textContent?.trim() === '已安装'))?.click()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid=\"agent-workflow-plugins\"] [role=\"switch\"]').length === 4");
      await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find(b => b.textContent?.trim() === '全部'))?.click()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");

      // Interactive audience filter checks
      await cdp.evalJson(`document.querySelector('[data-testid="marketplace-audience-shared"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"mkt-section-assistant-sdk\"]')");
      const sharedOnlyCount = await cdp.evalJson<number>(
        `document.querySelectorAll('[data-testid^="sdk-plugin-card-"]').length`,
      );
      assert.equal(sharedOnlyCount, 5);

      await cdp.evalJson(`document.querySelector('[data-testid="marketplace-audience-agent"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"mkt-section-shared\"]') && Boolean(document.querySelector('[data-testid=\"agent-workflow-plugins\"]'))");

      await cdp.evalJson(`document.querySelector('[data-testid="marketplace-audience-all"]')?.click()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");

      // 2. Switch to PureAssistantStage: verify profile card row order, abilities drawer hero + grouped card, and inline plugins drawer
      await cdp.evalJson(`document.querySelector('[data-testid="switch-assistant"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-abilities-btn\"]'))");

      // Ensure profile card is visible (click profile toggle if collapsed)
      await cdp.evalJson(`(() => {
        if (!document.querySelector('[data-testid="dot-plugins-row"]')) {
          document.querySelector('[data-testid="assistant-profile-toggle"]')?.click();
        }
      })()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"dot-plugins-row\"]'))");

      const rowOrder = await cdp.evalJson<{ browserTop: number; teaTop: number; pluginsTop: number; pluginsText: string }>(`(() => {
        const b = document.querySelector('[data-testid="dot-browser-row"]')?.getBoundingClientRect().top ?? -1;
        const t = document.querySelector('[data-testid="dot-teahouse-row"]')?.getBoundingClientRect().top ?? -1;
        const p = document.querySelector('[data-testid="dot-plugins-row"]');
        return {
          browserTop: Math.round(b),
          teaTop: Math.round(t),
          pluginsTop: Math.round(p?.getBoundingClientRect().top ?? -1),
          pluginsText: (p?.textContent || '').trim(),
        };
      })()`);
      assert.ok(rowOrder.browserTop < rowOrder.teaTop && rowOrder.teaTop < rowOrder.pluginsTop, `Expected browser < teahouse < plugins order, got ${JSON.stringify(rowOrder)}`);
      assert.match(rowOrder.pluginsText, /助理插件/);
      assert.match(rowOrder.pluginsText, /5\/15/);

      // Click dot-plugins-row -> opens inline plugins drawer in clean 1-column layout
      await cdp.evalJson(`document.querySelector('[data-testid="dot-plugins-row"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-plugins-space\"]'))");

      const drawerTabStyle = await cdp.evalJson<{ borderRadius: string; bg: string; activeBottomW: string }>(`(() => {
        const el = document.querySelector('[data-testid="assistant-plugins-audience-all"]');
        const cs = el ? getComputedStyle(el) : null;
        return {
          borderRadius: cs?.borderRadius || '',
          bg: cs?.backgroundColor || '',
          activeBottomW: cs?.borderBottomWidth || '',
        };
      })()`);
      assert.equal(drawerTabStyle.borderRadius, "0px", "Inline plugins drawer audience tabs must NOT be rounded pills");
      assert.equal(drawerTabStyle.bg, "rgba(0, 0, 0, 0)");
      assert.equal(drawerTabStyle.activeBottomW, "2px");

      for (const theme of ["light", "dark"] as const) {
        for (const [vw, vh] of [
          [1440, 900],
          [960, 780],
        ] as const) {
          await cdp.setViewport(vw, vh);
          await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
          await new Promise((r) => setTimeout(r, 40));
          const drawerGeom = await cdp.evalJson<{
            cardCount: number;
            overflowX: boolean;
            clipped: string[];
            occluded: string[];
            twoCardsSameRow: boolean;
            stageW: number;
            listW: number;
          }>(`(() => {
            const stage = document.querySelector('.v3-dot-drawer-stage');
            const mdList = document.querySelector('[data-testid="assistant-plugins-space"] .sdk-md-list');
            const cards = [...document.querySelectorAll('[data-testid="assistant-plugins-space"] [data-testid^="sdk-plugin-card-"]')];
            const firstRect = cards[0]?.getBoundingClientRect();
            const secondRect = cards[1]?.getBoundingClientRect();
            const clipped = [];
            const occluded = [];
            const stageRect = stage?.getBoundingClientRect();
            const controls = [...document.querySelectorAll('[data-testid="assistant-drawer"] button, [data-testid="assistant-drawer"] [role="switch"]')];
            for (const el of controls) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < -1 || r.right > window.innerWidth + 1) clipped.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 24));
              if (stageRect && r.top >= Math.max(0, stageRect.top) && r.bottom <= Math.min(window.innerHeight, stageRect.bottom)) {
                const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
                const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
                const hit = document.elementFromPoint(cx, cy);
                if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                  occluded.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 24));
                }
              }
            }
            return {
              cardCount: cards.length,
              overflowX: Boolean(stage && stage.scrollWidth > stage.clientWidth + 2),
              clipped,
              occluded,
              twoCardsSameRow: Boolean(firstRect && secondRect && Math.abs(firstRect.top - secondRect.top) < 4),
              stageW: Math.round(stageRect?.width || 0),
              listW: Math.round(mdList?.getBoundingClientRect().width || 0),
            };
          })()`);
          assert.equal(drawerGeom.cardCount, 15, `Expected 15 plugins in inline drawer (${theme} ${vw}x${vh})`);
          assert.equal(drawerGeom.overflowX, false, `Inline plugins drawer must have 0 horizontal overflow (${theme} ${vw}x${vh})`);
          assert.equal(drawerGeom.twoCardsSameRow, false, `Inline plugins drawer must stay single-column (${theme} ${vw}x${vh})`);
          assert.ok(
            drawerGeom.listW >= drawerGeom.stageW - 60,
            `P0-1: Narrow drawer .sdk-md-list must span full drawer width (not squeezed to 280px): listW=${drawerGeom.listW}, stageW=${drawerGeom.stageW}`,
          );
          assert.deepEqual(drawerGeom.clipped, [], `No clipped drawer controls (${theme} ${vw}x${vh})`);
          assert.deepEqual(drawerGeom.occluded, [], `No occluded drawer controls (${theme} ${vw}x${vh})`);
        }
      }

      // Bidirectional reversibility: Back button returns cleanly to abilities or profile card
      await cdp.setViewport(1440, 900);
      await cdp.evalJson(`document.querySelector('[data-testid="assistant-drawer-back-btn"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-abilities-space\"]') || document.querySelector('[data-testid=\"assistant-dot-companion-card\"]'))");

      // Open abilities drawer -> assert hero plugins card + quick chips + grouped comm card + click quick chip focuses image-gen
      await cdp.evalJson(`document.querySelector('[data-testid="assistant-abilities-btn"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-abilities-plugins-card\"]'))");
      const abilitiesText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="assistant-abilities-space"]')?.textContent || ''`,
      );
      assert.match(abilitiesText, /小羊插件工具包/);
      assert.match(abilitiesText, /已启 5 \/ 15/);
      assert.match(abilitiesText, /对外沟通与通用能力/);
      assert.match(abilitiesText, /社交账号/);
      assert.match(abilitiesText, /消息订阅/);
      assert.match(abilitiesText, /办事工具/);
      assert.match(abilitiesText, /定时与主动提醒/);

      // P1-1 & P1-2: Clicking lower quick chip (rss-radar) while /configs is still in-flight must NOT lock empty draft,
      // must open dedicated detail page with fetched feeds URL once resolved, and saving must preserve saved Relay values!
      await cdp.evalJson(`(() => {
        window.__BETA5_STATS__.enableDelayedConfigs();
      })()`);
      await cdp.evalJson(`document.querySelector('[data-testid="assistant-abilities-plugin-chip-rss-radar"]')?.click()`);
      await cdp.waitFor("document.querySelector('[data-testid=\"sdk-plugin-detail-page\"]')?.getAttribute('data-plugin-detail') === 'rss-radar' && Boolean(document.querySelector('[data-testid=\"sdk-plugin-form-rss-radar\"]'))");
      await cdp.evalJson(`window.__BETA5_STATS__.releaseDelayedConfigs()`);
      await cdp.waitFor(`(() => {
        const inp = document.querySelector('[data-testid="sdk-plugin-form-rss-radar"] input');
        return Boolean(inp && inp.value.includes('feeds.example.com/tech.xml'));
      })()`);

      // Clicking save without re-typing must preserve feeds.example.com/tech.xml (NOT overwrite with null!)
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-save-btn-rss-radar"]')?.click()`);
      await cdp.waitFor(`window.__BETA5_STATS__.getSavedPayloads().some(p => p.id === 'rss-radar')`);
      const savedPayloads = await cdp.evalJson<Array<{ id: string; body: { values?: Record<string, unknown> } }>>(`window.__BETA5_STATS__.getSavedPayloads()`);
      const rssSave = savedPayloads.find((p) => p.id === "rss-radar");
      assert.equal(rssSave?.body?.values?.defaultFeeds, "https://feeds.example.com/tech.xml", "Saving after quick-chip jump must preserve fetched Relay config values");

      // P0-1: In narrow drawer detail view, detail pane MUST also span full drawer width (not squeezed to 280px)
      const narrowDetailWidth = await cdp.evalJson<{ detailW: number; stageW: number }>(`(() => ({
        detailW: Math.round(document.querySelector('[data-testid="sdk-plugin-detail-page"]')?.getBoundingClientRect().width || 0),
        stageW: Math.round(document.querySelector('.v3-dot-drawer-stage')?.getBoundingClientRect().width || 0),
      }))()`);
      assert.ok(
        narrowDetailWidth.detailW >= narrowDetailWidth.stageW - 60,
        `Narrow drawer detail pane must fill drawer width: detailW=${narrowDetailWidth.detailW}, stageW=${narrowDetailWidth.stageW}`,
      );

      // In narrow drawer detail view, Back button returns cleanly to the master list
      await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-detail-back"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"sdk-plugin-card-image-gen\"]'))");

      // P2-1: AssistantPluginsSpace renders explicit empty state when search has 0 matches
      await cdp.evalJson(`(() => {
        const input = document.querySelector('[data-testid="assistant-plugins-search-input"]');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'no-such-plugin-zzz');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await cdp.waitFor(`(document.querySelector('[data-testid="assistant-plugins-space"]')?.textContent || '').includes('无匹配的助理插件')`);

      // 3. Inline anchor polish: "Assistant" renders cleanly inside 440px split pane without clipping
      await cdp.evalJson(`document.querySelector('[data-testid="switch-anchor"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"inline-prose-anchor\"]'))");
      const anchorCheck = await cdp.evalJson<{ text: string; truncated: boolean }>(`(() => {
        const label = document.querySelector('.asst-inline-anchor-label');
        return {
          text: (label?.textContent || '').trim(),
          truncated: Boolean(label && label.scrollWidth > label.clientWidth + 1),
        };
      })()`);
      assert.equal(anchorCheck.text, "Assistant");
      assert.equal(anchorCheck.truncated, false, "'Assistant' inline anchor label must never truncate");

      assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
