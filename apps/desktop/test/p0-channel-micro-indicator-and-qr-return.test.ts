/**
 * Permanent real Vite + Headless Chrome regression suite for Track 1 (v0.3.46-beta.4):
 * 1. Desktop `publishConfig` / `loadAssistantConfig` same-`rev` `connecting -> connected` live refresh.
 * 2. Real Chrome Assistant timeline across Light & Dark × Wide (1280px) & Narrow (360px):
 *    - 0 top gray origin boxes, 0 `m.wechat`, 0 `[微信]` bubble prefixes, 0 floating pills above active streaming trace.
 *    - Borderless bottom meta-row micro-indicators (`● 微信 · HH:MM`, `● 微信群 · 张三 · HH:MM`,
 *      `HH:MM · ● 同步回微信`, `HH:MM · ● 发往 QQ`), 0 channel label on default App turns,
 *      distinct channel accent dot colors, 0 clipping, 0 occlusion, 0 console/page errors.
 * 3. Real Chrome Social QR Setup (`AssistantSocialAccountsSpace`):
 *    - Same-`rev` bridge status badge live flip (`连接中` -> `长轮询在线 · 已认主`).
 *    - QR completion checkmark + auto-return to parent 社交账号 list after `QR_COMPLETE_AUTO_RETURN_MS` (1200ms)
 *      + bidirectional re-entry via「管理」.
 *    - 1-click manual「立即返回」cancels pending timer and returns immediately.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  PROTOCOL_VERSION,
  QR_COMPLETE_AUTO_RETURN_MS,
  type AssistantConfigView,
  type AssistantItem,
  type AssistantState,
  type Device,
} from "@herdr-pocket/protocol";
import { assistantConfigStore, loadAssistantConfig } from "../src/lib/assistant.ts";
import { formatOriginMicroIndicator, formatOriginSourceBadge } from "../src/lib/assistantInlineProse.ts";
import { settingsStore } from "../src/lib/store.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WIDE_VIEWPORT = { width: 1280, height: 860 } as const;
const NARROW_VIEWPORT = { width: 360, height: 800 } as const;
const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 20_000;
const CDP_POLL_INTERVAL_MS = 50;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 12;
const RM_RETRY_DELAY_MS = 100;
const AUTO_RETURN_SETTLE_BUDGET_MS = QR_COMPLETE_AUTO_RETURN_MS + 2_200;
const MANUAL_RETURN_SLA_MS = 600;
const INITIAL_CONFIG_REV = 7;
const STALE_CONFIG_REV = 6;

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
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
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

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload]);
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientTextFrames(buf: Buffer): string[] {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f;
    const masked = (buf[offset + 1]! & 0x80) !== 0;
    let payloadLen = buf[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buf.length) break;
      payloadLen = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buf.length) break;
    const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const data = Buffer.from(buf.subarray(cursor, cursor + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] = data[i]! ^ mask[i % 4]!;
      }
    }
    if (opcode === 0x01) messages.push(data.toString("utf8"));
    offset = cursor + payloadLen;
  }
  return messages;
}

class HeadlessCdpClient {
  private proc: ChildProcess;
  private exitPromise: Promise<void>;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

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
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught exception");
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

  static async launch(bin: string): Promise<HeadlessCdpClient> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t1-channel-cdp-"));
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

    const port = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const done = (err: Error | null, p?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        if (err) reject(err);
        else resolve(p!);
      };
      const timer = setTimeout(
        () => done(new Error(`Chrome DevTools boot timed out after ${CHROME_BOOT_TIMEOUT_MS}ms: ${stderr.slice(0, 300)}`)),
        CHROME_BOOT_TIMEOUT_MS,
      );
      const poll = setInterval(() => {
        const activePortFile = path.join(userDataDir, "DevToolsActivePort");
        if (!fs.existsSync(activePortFile)) return;
        const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
        const parsed = Number(firstLine);
        if (Number.isInteger(parsed) && parsed > 0) done(null, parsed);
      }, CDP_POLL_INTERVAL_MS);
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (m?.[1]) done(null, Number(m[1]));
      });
      proc.once("exit", (code) => done(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
    });

    let pageWsUrl: string | undefined;
    const deadline = Date.now() + 8_000;
    while (!pageWsUrl && Date.now() < deadline) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
        const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? targets[0]?.webSocketDebuggerUrl;
      } catch {
        // retry
      }
      if (!pageWsUrl) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    assert.ok(pageWsUrl, "CDP page WebSocket URL required");

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WS open failed")), { once: true });
    });

    const client = new HeadlessCdpClient(proc, exitPromise, ws, userDataDir);
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    return client;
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
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async evalJson<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`Boolean(${predicateExpr})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const preview = await this.evalJson<string>(`(document.body?.innerText || "").slice(0, 320)`).catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr}\nCONSOLE: ${JSON.stringify(this.consoleErrors)}\nPAGE: ${JSON.stringify(this.pageErrors)}\nBODY: ${preview}`,
    );
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch {}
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

describe("Track 1 Desktop: Same-rev bridge refresh, borderless channel micro-indicators & QR auto-return", () => {
  test("Desktop publishConfig accepts same-rev bridge liveState transitions while rejecting strictly older revs", async () => {
    const origFetch = globalThis.fetch;
    const origServer = settingsStore.get().server;
    const origConfig = assistantConfigStore.get().config;

    let responsePayload: AssistantConfigView = {
      rev: INITIAL_CONFIG_REV,
      name: "小羊",
      providers: [],
      models: [],
      voice: { provider: null, key: { set: false, hint: null, from: null } },
      connectors: [
        {
          id: "c_wx_1",
          kind: "wechat",
          role: "im",
          label: "微信",
          enabled: true,
          liveState: "connecting",
          ownerPaired: true,
        },
      ],
      edited: false,
      warnings: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/v1/assistant/prompts")) {
        return new Response(JSON.stringify({ prompts: [] }), { status: 200 });
      }
      return new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      assistantConfigStore.set({ config: null, loaded: false, loading: false });

      assert.equal(await loadAssistantConfig(), true);
      assert.equal(assistantConfigStore.get().config?.connectors?.[0]?.liveState, "connecting");

      // Same rev (7) with liveState transition connecting -> connected MUST update store immediately!
      responsePayload = {
        ...responsePayload,
        rev: INITIAL_CONFIG_REV,
        connectors: [
          {
            id: "c_wx_1",
            kind: "wechat",
            role: "im",
            label: "微信",
            enabled: true,
            liveState: "connected",
            ownerPaired: true,
          },
        ],
      };
      assert.equal(await loadAssistantConfig(), true);
      assert.equal(
        assistantConfigStore.get().config?.connectors?.[0]?.liveState,
        "connected",
        "same-rev bridge liveState transition MUST NOT be dropped by publishConfig",
      );

      // Strictly older rev (6) must still be ignored
      responsePayload = {
        ...responsePayload,
        rev: STALE_CONFIG_REV,
        connectors: [
          {
            id: "c_wx_1",
            kind: "wechat",
            role: "im",
            label: "微信",
            enabled: true,
            liveState: "connecting",
            ownerPaired: false,
          },
        ],
      };
      assert.equal(await loadAssistantConfig(), true);
      assert.equal(
        assistantConfigStore.get().config?.connectors?.[0]?.liveState,
        "connected",
        "strictly older rev must still be rejected",
      );

      // P1-3: Out-of-order concurrent same-rev loads: slow connecting MUST NOT overwrite fresher fast connected!
      let releaseSlowConfig!: () => void;
      let slowConfigStarted!: () => void;
      const slowStartedPromise = new Promise<void>((r) => {
        slowConfigStarted = r;
      });
      let configGetIdx = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/v1/assistant/prompts")) {
          return new Response(JSON.stringify({ prompts: [] }), { status: 200 });
        }
        configGetIdx += 1;
        if (configGetIdx === 1) {
          slowConfigStarted();
          await new Promise<void>((r) => {
            releaseSlowConfig = r;
          });
          return new Response(
            JSON.stringify({
              ...responsePayload,
              rev: INITIAL_CONFIG_REV,
              connectors: [
                {
                  id: "c_wx_1",
                  kind: "wechat",
                  role: "im",
                  label: "微信",
                  enabled: true,
                  liveState: "connecting",
                  ownerPaired: true,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ...responsePayload,
            rev: INITIAL_CONFIG_REV,
            connectors: [
              {
                id: "c_wx_1",
                kind: "wechat",
                role: "im",
                label: "微信",
                enabled: true,
                liveState: "connected",
                ownerPaired: true,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const slowLoad = loadAssistantConfig();
      await slowStartedPromise;
      const fastLoad = loadAssistantConfig();
      await fastLoad;
      assert.equal(assistantConfigStore.get().config?.connectors?.[0]?.liveState, "connected");
      releaseSlowConfig();
      await slowLoad;
      assert.equal(
        assistantConfigStore.get().config?.connectors?.[0]?.liveState,
        "connected",
        "P1-3: slower out-of-order same-rev connecting response MUST NOT regress newer connected state",
      );

      // Pure helper parity checks: opaque m.wechat stripped, human names kept
      assert.equal(
        formatOriginSourceBadge({ channel: "wechat", chatType: "dm", sender: "m.wechat" }),
        "来自 微信",
      );
      assert.equal(
        formatOriginSourceBadge({ channel: "wechat", chatType: "dm", sender: "酒馆店长" }),
        "来自 微信 · 酒馆店长",
      );
      assert.equal(
        formatOriginMicroIndicator({ channel: "wechat", chatType: "dm", sender: "m.wechat", direction: "inbound" }, "user"),
        "微信",
      );
      assert.equal(
        formatOriginMicroIndicator({ channel: "wechat", chatType: "group", sender: "张三", direction: "inbound" }, "user"),
        "微信群 · 张三",
      );
      assert.equal(
        formatOriginMicroIndicator({ channel: "wechat", chatType: "dm", direction: "outbound_reply" }, "assistant"),
        "同步回微信",
      );
      assert.equal(
        formatOriginMicroIndicator({ channel: "qq", chatType: "dm", direction: "outbound_reachout" }, "assistant"),
        "发往 QQ",
      );
      assert.equal(
        formatOriginMicroIndicator({ channel: "app", chatType: "dm" }, "user"),
        null,
      );
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set({ server: origServer });
      assistantConfigStore.set({ config: origConfig });
    }
  });

  test("Real Vite + Chrome (Light & Dark × 1280px & 360px): refined borderless meta-row micro-indicators, 0 m.wechat / 0 [微信], 0 active-stream floating pills, 0 overlap/clipping", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required for real-browser acceptance");

    const now = Date.now();
    const hostDevice: Device = { id: "mac-1", name: "Demo-Mac", kind: "host", online: true, lastSeen: now };
    const items: AssistantItem[] = [
      {
        id: "u-app-1",
        ts: now - 60_000,
        role: "user",
        text: "帮我看下今天安排",
        via: "text",
      },
      {
        id: "a-app-1",
        ts: now - 55_000,
        role: "assistant",
        text: "今天上午十点有产品评审，其余时间空闲。",
        via: "text",
      },
      {
        id: "u-wx-owner-legacy",
        ts: now - 40_000,
        role: "user",
        text: "[微信] 你好",
        via: "text",
        origin: {
          channel: "wechat",
          chatType: "dm",
          sender: "m.wechat",
          senderId: "wxid_owner@im.wechat",
          direction: "inbound",
        },
      },
      {
        id: "a-wx-reply",
        ts: now - 35_000,
        role: "assistant",
        text: "你好，微信消息我已收到。",
        via: "text",
        origin: {
          channel: "wechat",
          chatType: "dm",
          direction: "outbound_reply",
          deliveredChannels: ["wechat"],
        },
      },
      {
        id: "u-wx-group-human",
        ts: now - 25_000,
        role: "user",
        text: "[微信] 晚上七点开会别忘了",
        via: "text",
        origin: {
          channel: "wechat",
          chatType: "group",
          sender: "张三",
          direction: "inbound",
        },
      },
      {
        id: "a-qq-reachout",
        ts: now - 15_000,
        role: "assistant",
        text: "已顺手把会议提醒同步发到 QQ。",
        via: "text",
        origin: {
          channel: "qq",
          chatType: "dm",
          direction: "outbound_reachout",
          deliveredChannels: ["qq"],
        },
      },
      {
        id: "a-wx-streaming",
        ts: now - 2_000,
        role: "assistant",
        text: "",
        thinking: "正在整理回复要点",
        thinkingStreaming: true,
        streaming: true,
        via: "text",
        origin: {
          channel: "wechat",
          chatType: "dm",
          direction: "outbound_reply",
        },
      },
    ];

    const state: AssistantState = {
      items,
      busy: true,
      ready: true,
      voice: false,
      reminders: [],
      settings: { confirm: "never" },
    };

    const wsClients = new Set<net.Socket>();
    const relayPort = await allocateEphemeralPort();
    const relayServer = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      const pathname = new URL(req.url ?? "/", `http://127.0.0.1:${relayPort}`).pathname;
      const sendJson = (data: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (pathname === "/v1/assistant") return sendJson(state);
      if (pathname === "/v1/assistant/config") {
        return sendJson({
          rev: 1,
          name: "小羊",
          providers: [],
          models: [],
          voice: { provider: null, key: { set: false, hint: null, from: null } },
          connectors: [],
          edited: false,
          warnings: [],
        });
      }
      if (pathname === "/v1/assistant/settings") return sendJson({ confirm: "never" });
      if (pathname === "/v1/lifecycle") return sendJson({ lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now } });
      if (pathname === "/v1/ui-state") return sendJson({ uiState: null });
      if (pathname === "/v1/devices") return sendJson({ devices: [hostDevice] });
      return sendJson({ ok: true, items: [], prompts: [], tasks: [] });
    });

    relayServer.on("upgrade", (req, socket) => {
      const secKey = req.headers["sec-websocket-key"];
      if (typeof secKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(secKey + WS_GUID).digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );
      wsClients.add(socket);
      socket.on("close", () => wsClients.delete(socket));
      socket.on("error", () => wsClients.delete(socket));
      socket.on("data", (chunk) => {
        for (const raw of decodeMaskedClientTextFrames(chunk)) {
          try {
            const parsed = JSON.parse(raw) as { type?: string };
            if (parsed.type === "hello") {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    type: "welcome",
                    version: PROTOCOL_VERSION,
                    device: { id: "qa-desktop", name: "QA", kind: "viewer", online: true, lastSeen: Date.now() },
                    tutorialStatus: 2,
                    lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now },
                  }),
                ),
              );
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "snapshot", devices: [hostDevice], agents: [] })));
            } else if (parsed.type === "ping") {
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "pong" })));
            }
          } catch {
            // ignore
          }
        }
      });
    });

    await new Promise<void>((resolve) => relayServer.listen(relayPort, "127.0.0.1", resolve));
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;

    const vitePort = await allocateEphemeralPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t1-vite-timeline-"));
    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
    });
    await vite.listen();
    const appUrl = vite.resolvedUrls?.local?.[0];
    assert.ok(appUrl);

    const cdp = await HeadlessCdpClient.launch(chromeBin);
    t.after(async () => {
      await cdp.close();
      for (const s of wsClients) {
        try { s.destroy(); } catch {}
      }
      relayServer.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
    });

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [WIDE_VIEWPORT, NARROW_VIEWPORT] as const) {
        const passTag = `${theme}@${vp.width}x${vp.height}`;
        cdp.consoleErrors.length = 0;
        cdp.pageErrors.length = 0;
        await cdp.setViewport(vp.width, vp.height);
        await cdp.navigate("about:blank");

        const injected = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            if (location.protocol !== "about:") {
              try {
                localStorage.clear();
                sessionStorage.clear();
                localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                  server: ${JSON.stringify(relayBaseUrl)},
                  token: "qa-t1-token",
                  deviceId: "qa-desktop",
                  deviceName: "QA",
                }));
                localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                  theme: ${JSON.stringify(theme)},
                  onboarding: "done",
                  tutorialStatus: 2,
                  lastServer: ${JSON.stringify(relayBaseUrl)},
                }));
                localStorage.setItem("herdr-pocket.demo-lifecycle-v1", JSON.stringify({
                  onboardingCompleted: true,
                  onboardingCompletedAt: Date.now(),
                  assistantStageMode: "assistant",
                }));
                localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
                  ${JSON.stringify(relayBaseUrl)}: { status: "completed", version: 99, updatedAt: Date.now() },
                }));
              } catch {}
            }
          `,
        })) as { identifier?: string };

        try {
          await cdp.navigate(`${appUrl}?qa-theme=${theme}`);
          await cdp.waitFor(`document.readyState === "complete" && document.querySelector("#root") !== null`);
        } finally {
          if (injected.identifier) {
            await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injected.identifier }).catch(() => {});
          }
        }

        await cdp.waitFor(
          `document.querySelectorAll('[data-testid="assistant-origin-tag"]').length >= 4 || Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "助理")`,
        );
        await cdp.evalJson(`(() => {
          if (document.querySelectorAll('[data-testid="assistant-origin-tag"]').length < 4) {
            const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "助理");
            if (btn) btn.click();
          }
        })()`);
        await cdp.waitFor(`document.querySelectorAll('[data-testid="assistant-origin-tag"]').length === 4`);
        await cdp.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);

        const domAudit = await cdp.evalJson<{
          fullText: string;
          userBubbleTexts: string[];
          tags: Array<{
            text: string;
            channel: string;
            inMetaRow: boolean;
            belowBubble: boolean;
            borderTopWidth: string;
            bg: string;
            dotBg: string;
            clipped: boolean;
          }>;
          appRowsOriginCount: number;
          liveTurnOriginCount: number;
          occludedButtons: string[];
          clippedButtons: string[];
        }>(`(() => {
          const scroll = document.querySelector('.assistant-pane-root .chat-scroll') || document.body;
          const fullText = scroll.innerText || '';
          const rows = Array.from(document.querySelectorAll('.assistant-pane-root .bubble-row'));
          const userBubbleTexts = Array.from(document.querySelectorAll('.assistant-pane-root .bubble.user')).map((b) => (b.textContent || '').trim());

          const tags = Array.from(document.querySelectorAll('[data-testid="assistant-origin-tag"]')).map((el) => {
            el.scrollIntoView({ block: 'center', inline: 'nearest' });
            const cs = getComputedStyle(el);
            const dot = el.querySelector('.asst-origin-tag-dot');
            const dotBg = dot ? getComputedStyle(dot).backgroundColor : '';
            const row = el.closest('.bubble-row');
            const bubble = row?.querySelector('.bubble');
            const er = el.getBoundingClientRect();
            const br = bubble?.getBoundingClientRect();
            const belowBubble = br ? er.top >= br.bottom - 1 : true;
            const clipped = er.left < -0.5 || er.right > window.innerWidth + 0.5 || er.width <= 0 || er.height <= 0;
            return {
              text: (el.textContent || '').trim(),
              channel: el.getAttribute('data-channel') || '',
              inMetaRow: Boolean(el.closest('.asst-msg-meta')),
              belowBubble,
              borderTopWidth: cs.borderTopWidth,
              bg: cs.backgroundColor,
              dotBg,
              clipped,
            };
          });

          const appRows = rows.filter((r) => (r.textContent || '').includes('帮我看下今天安排') || (r.textContent || '').includes('产品评审'));
          const appRowsOriginCount = appRows.reduce((acc, r) => acc + r.querySelectorAll('[data-testid="assistant-origin-tag"]').length, 0);

          const liveRows = rows.filter((r) => r.classList.contains('is-live-turn'));
          const liveTurnOriginCount = liveRows.reduce((acc, r) => acc + r.querySelectorAll('[data-testid="assistant-origin-tag"]').length, 0);

          const occludedButtons = [];
          const clippedButtons = [];
          const btns = Array.from(document.querySelectorAll('.assistant-pane-root .asst-msg-meta button'));
          for (const btn of btns) {
            btn.scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.left < -0.5 || r.right > window.innerWidth + 0.5 || r.top < -0.5 || r.bottom > window.innerHeight + 0.5) {
              clippedButtons.push((btn.textContent || '').trim());
              continue;
            }
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== btn && !btn.contains(hit))) {
              occludedButtons.push((btn.textContent || '').trim());
            }
          }

          return { fullText, userBubbleTexts, tags, appRowsOriginCount, liveTurnOriginCount, occludedButtons, clippedButtons };
        })()`);

        assert.equal(domAudit.fullText.includes("m.wechat"), false, `[${passTag}] 0 m.wechat leak`);
        assert.equal(domAudit.fullText.includes("[微信]"), false, `[${passTag}] 0 [微信] prefix leak`);
        assert.equal(domAudit.fullText.includes("来自 微信"), false, `[${passTag}] 0 bulky top 来自 微信 pill`);
        assert.equal(domAudit.fullText.includes("已通过微信回复"), false, `[${passTag}] 0 bulky top 已通过微信回复 pill`);

        assert.ok(domAudit.userBubbleTexts.includes("你好"), `[${passTag}] WeChat DM user bubble renders clean 你好`);
        assert.ok(domAudit.userBubbleTexts.includes("晚上七点开会别忘了"), `[${passTag}] WeChat group user bubble renders clean prose`);

        assert.equal(domAudit.appRowsOriginCount, 0, `[${passTag}] default App messages must render 0 channel tags`);
        assert.equal(domAudit.liveTurnOriginCount, 0, `[${passTag}] streaming thinking turn must render 0 floating origin pills`);

        assert.deepEqual(
          domAudit.tags.map((tag) => tag.text),
          ["微信", "同步回微信", "微信群 · 张三", "发往 QQ"],
          `[${passTag}] refined bottom meta micro-indicators mismatch`,
        );

        for (const tag of domAudit.tags) {
          assert.equal(tag.inMetaRow, true, `[${passTag}] tag "${tag.text}" must sit inside .asst-msg-meta`);
          assert.equal(tag.belowBubble, true, `[${passTag}] tag "${tag.text}" must sit below bubble (never above)`);
          assert.equal(tag.borderTopWidth, "0px", `[${passTag}] tag "${tag.text}" must be borderless`);
          assert.equal(tag.bg, "rgba(0, 0, 0, 0)", `[${passTag}] tag "${tag.text}" must have transparent background`);
          assert.equal(tag.clipped, false, `[${passTag}] tag "${tag.text}" must not clip`);
        }

        const wechatDot = domAudit.tags.find((tag) => tag.channel === "wechat")?.dotBg;
        const qqDot = domAudit.tags.find((tag) => tag.channel === "qq")?.dotBg;
        assert.ok(wechatDot && qqDot && wechatDot !== qqDot, `[${passTag}] channel dots must have distinct semantic colors (wechat=${wechatDot}, qq=${qqDot})`);

        assert.deepEqual(domAudit.clippedButtons, [], `[${passTag}] 0 clipped meta buttons`);
        assert.deepEqual(domAudit.occludedButtons, [], `[${passTag}] 0 occluded meta buttons`);
        assert.deepEqual(cdp.pageErrors, [], `[${passTag}] 0 page errors`);
        assert.deepEqual(cdp.consoleErrors, [], `[${passTag}] 0 console errors`);
      }
    }
  });

  test("Real Vite + Chrome Desktop Social QR setup: same-rev 连接中->已连接 badge flip, 1200ms auto-return, manual 立即返回 & bidirectional 管理 re-entry", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required");

    const harnessEntry = `
      import React, { useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AssistantSocialAccountsSpace } from "./src/components/AssistantInlineWorkspace";
      import { assistantConfigStore, loadAssistantConfig } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import type { AssistantConfigView, AssistantConnectorConfig } from "@herdr-pocket/protocol";

      let liveRev = 10;
      let liveConnectors: AssistantConnectorConfig[] = [
        {
          id: "c_wx_connecting",
          kind: "wechat",
          role: "im",
          label: "微信旧号",
          enabled: true,
          liveState: "connecting",
          ownerPaired: true,
        },
      ];
      let attemptSeq = 0;
      const attempts = new Map<string, { id: string; platform: string; polls: number; completeOnPoll: boolean }>();

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.includes("/v1/assistant/prompts")) {
          return new Response(JSON.stringify({ prompts: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/v1/assistant/config") && method === "GET") {
          const cfg: AssistantConfigView = {
            rev: liveRev,
            name: "小羊",
            providers: [],
            models: [],
            voice: { provider: null, key: { set: false, hint: null, from: null } },
            connectors: liveConnectors,
            edited: false,
            warnings: [],
          };
          return new Response(JSON.stringify(cfg), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/v1/assistant/social/provision/start")) {
          const body = JSON.parse(String(init?.body || "{}")) as { platform?: string };
          const platform = body.platform || "wechat";
          const id = "att_" + (++attemptSeq);
          attempts.set(id, { id, platform, polls: 0, completeOnPoll: false });
          return new Response(
            JSON.stringify({
              id,
              platform,
              status: "pending",
              qrUrl: "https://pocket.example.com/qr/" + platform + "/" + id,
              instruction: "请扫码确认接入",
              statusText: "等待扫码",
              createdAt: Date.now(),
              expiresAt: Date.now() + 180000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1/assistant/social/provision/")) {
          const parts = url.split("/v1/assistant/social/provision/")[1] || "";
          const id = parts.split("/")[0] || "";
          if (method === "DELETE") {
            attempts.delete(id);
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
          }
          const rec = attempts.get(id);
          if (!rec) return new Response(JSON.stringify({ status: "expired" }), { status: 200 });
          rec.polls += 1;
          if (rec.completeOnPoll) {
            if (!liveConnectors.some((c) => c.id === "c_new_" + rec.platform)) {
              liveConnectors = [
                ...liveConnectors,
                {
                  id: "c_new_" + rec.platform,
                  kind: rec.platform as AssistantConnectorConfig["kind"],
                  role: "im",
                  label: rec.platform === "qq" ? "QQ新号" : "微信新号",
                  enabled: true,
                  liveState: "connected",
                  ownerPaired: true,
                },
              ];
            }
            return new Response(
              JSON.stringify({
                id: rec.id,
                platform: rec.platform,
                status: "connected",
                // Keep qrUrl populated to verify completed checkmark wins over stale qrImageUrl!
                qrUrl: "https://pocket.example.com/qr/" + rec.platform + "/" + rec.id,
                instruction: "已扫码确认",
                statusText: "已接入",
                connectorId: "c_new_" + rec.platform,
                connectorLabel: rec.platform === "qq" ? "QQ新号" : "微信新号",
                createdAt: Date.now(),
                expiresAt: Date.now() + 180000,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              id: rec.id,
              platform: rec.platform,
              status: "pending",
              qrUrl: "https://pocket.example.com/qr/" + rec.platform + "/" + rec.id,
              instruction: "请扫码确认接入",
              statusText: "等待扫码",
              createdAt: Date.now(),
              expiresAt: Date.now() + 180000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return origFetch(input, init);
      };

      settingsStore.set({ server: "https://pocket.example.com" });

      function Harness() {
        useEffect(() => {
          void loadAssistantConfig();
          (window as any).__t1QrHarness = {
            flipWechatConnectedSameRev: async () => {
              liveConnectors = liveConnectors.map((c) =>
                c.id === "c_wx_connecting" ? { ...c, liveState: "connected", ownerPaired: true } : c,
              );
              await loadAssistantConfig();
            },
            completeLatestAttempt: () => {
              const latest = [...attempts.values()].at(-1);
              if (latest) latest.completeOnPoll = true;
            },
            getStoreLiveState: () => assistantConfigStore.get().config?.connectors?.[0]?.liveState,
          };
        }, []);

        return (
          <ToastProvider>
            <div style={{ width: "100vw", minHeight: "100vh", padding: 16, boxSizing: "border-box", background: "var(--surface)" }}>
              <div style={{ maxWidth: 460, margin: "0 auto" }}>
                <AssistantSocialAccountsSpace />
              </div>
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<Harness />);
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__t1_qr_auto_return_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "t1-qr-auto-return-harness",
      resolveId(id) {
        if (id === "/__t1_qr_auto_return_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__t1_qr_auto_return_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Track 1 QR Auto Return</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__t1_qr_auto_return_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__t1_qr_auto_return_harness.html", rawHtml)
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

    const port = await allocateEphemeralPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t1-vite-qr-"));
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpClient | null = null;

    t.after(async () => {
      if (cdp) await cdp.close();
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close();
      }
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS });
    });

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

    cdp = await HeadlessCdpClient.launch(chromeBin);
    await cdp.setViewport(WIDE_VIEWPORT.width, WIDE_VIEWPORT.height);
    await cdp.navigate(`http://127.0.0.1:${port}/__t1_qr_auto_return_harness.html`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`);

    // 1. Same-rev bridge liveState flip (连接中 -> 长轮询在线 · 已认主)
    await cdp.waitFor(`document.body.innerText.includes("连接中")`);
    await cdp.evalJson(`window.__t1QrHarness.flipWechatConnectedSameRev()`);
    await cdp.waitFor(`document.body.innerText.includes("长轮询在线 · 已认主") && !document.body.innerText.includes("连接中")`);

    // 2. Flow A: WeChat QR completion renders green checkmark + auto-returns to parent list after ~1200ms
    await cdp.evalJson(`document.querySelector('[data-testid="social-platform-wechat"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-qr-provision-stage"] img') !== null`);
    await cdp.evalJson(`window.__t1QrHarness.completeLatestAttempt()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-qr-completed-banner"]') !== null`);
    const completedText = await cdp.evalJson<string>(`document.querySelector('[data-testid="social-qr-provision-stage"]').innerText`);
    assert.match(completedText, /已接入 微信，正在返回社交账号列表/);
    assert.match(completedText, /立即返回/);

    // Wait for automatic return after QR_COMPLETE_AUTO_RETURN_MS (1200ms)
    await cdp.waitFor(
      `document.querySelector('[data-testid="social-platform-list"]') !== null && document.querySelector('[data-testid="social-platform-detail"]') === null`,
      AUTO_RETURN_SETTLE_BUDGET_MS,
    );
    const listAfterAutoReturn = await cdp.evalJson<string>(`document.body.innerText`);
    assert.match(listAfterAutoReturn, /微信新号/, "newly connected WeChat account must appear in parent list after auto-return");

    // Bidirectional check: clicking 管理 re-opens WeChat detail cleanly
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "管理");
      if (btn) btn.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-platform-detail"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="social-detail-back"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`);

    // 3. Flow B: QQ QR completion -> 1-click manual 立即返回 returns immediately before 1200ms timer
    await cdp.evalJson(`document.querySelector('[data-testid="social-platform-qq"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-qr-provision-stage"] img') !== null`);
    await cdp.evalJson(`window.__t1QrHarness.completeLatestAttempt()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-qr-return-now"]') !== null`);
    const tBeforeManual = Date.now();
    await cdp.evalJson(`document.querySelector('[data-testid="social-qr-return-now"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="social-platform-list"]') !== null`, MANUAL_RETURN_SLA_MS);
    assert.ok(Date.now() - tBeforeManual < MANUAL_RETURN_SLA_MS, "manual 立即返回 must navigate back immediately");
    const listAfterManual = await cdp.evalJson<string>(`document.body.innerText`);
    assert.match(listAfterManual, /QQ新号/);

    assert.deepEqual(cdp.pageErrors, [], "Zero page errors during QR auto-return & manual return");
    assert.deepEqual(cdp.consoleErrors, [], "Zero console errors during QR auto-return & manual return");
  });
});
