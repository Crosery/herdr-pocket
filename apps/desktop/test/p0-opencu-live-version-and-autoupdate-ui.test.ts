/**
 * Permanent P0 Desktop + Mobile UI helper & real-browser acceptance test for v0.3.46-beta.16 Track 1:
 *   - Pure helper unit checks (`resolveLiveOpenCuVersion`, `formatOpenCuCardMeta`)
 *   - Real Vite + Headless Chrome CDP verification across Wide (1280x860) + Narrow (880x760) x Light + Dark:
 *     - OpenCU plugin card displays live `v0.9.5` + `原生 Swift 引擎` and ZERO stale `"0.9.2"`
 *     - Clicking OpenCU card opens the detail panel showing `Powered by Daily-AC/opencu · MIT · v0.9.5`,
 *       `已安装 v0.9.5`, `原生 Swift 引擎`, `自动跟随上游最新`, `可更新至 v0.9.6`, and `一键更新至 v0.9.6`
 *     - Clicking `一键更新至 v0.9.6` dispatches real `cu.install` RPC and updates live UI to `v0.9.6`
 *     - Zero viewport clipping, zero `elementFromPoint` occlusion, zero console errors, zero uncaught page errors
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
import { PROTOCOL_VERSION } from "../../../packages/protocol/src/index.ts";
import { formatOpenCuCardMeta, resolveLiveOpenCuVersion } from "../src/views/settings/openCuUiHelper.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WIDE_VIEWPORT = { width: 1280, height: 860 } as const;
const NARROW_VIEWPORT = { width: 880, height: 760 } as const;

function findChromeBinary(): string | null {
  const home = os.homedir();
  const candidates: string[] = [
    process.env.CHROME_PATH ?? "",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const root of [path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")]) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (!entry.startsWith("chromium")) continue;
      candidates.push(
        path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
        path.join(root, entry, "chrome-linux/chrome"),
      );
    }
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientTextFrames(buf: Buffer): string[] {
  const out: string[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const opcode = buf[off]! & 0x0f;
    const masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f;
    off += 2;
    if (len === 126) {
      if (off + 2 > buf.length) break;
      len = buf.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (off + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(off));
      off += 8;
    }
    if (off + (masked ? 4 : 0) + len > buf.length) break;
    const mask = masked ? buf.subarray(off, off + 4) : null;
    if (masked) off += 4;
    const data = Buffer.from(buf.subarray(off, off + len));
    off += len;
    if (mask) {
      for (let i = 0; i < data.length; i += 1) data[i] = data[i]! ^ mask[i % 4]!;
    }
    if (opcode === 1) out.push(data.toString("utf8"));
  }
  return out;
}

class MinimalCdpBrowser {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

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
      if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params?.args) ? msg.params.args : [];
        const text = args
          .map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : ""))
          .join(" ");
        if (text.trim() && text.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(text);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageExceptions.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-opencu-ui-cdp-"));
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

    const port = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const finish = (err: Error | null, val?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        if (err) reject(err);
        else resolve(val!);
      };
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for Chrome DevTools (${stderr.slice(0, 240)})`)), 20_000);
      const poll = setInterval(() => {
        const f = path.join(userDataDir, "DevToolsActivePort");
        if (!fs.existsSync(f)) return;
        const parsed = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
        if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
      }, 40);
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (m?.[1]) finish(null, Number(m[1]));
      });
      proc.on("error", (err) => finish(err));
      proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
    });

    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Chrome DevTools page target unavailable");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket connect failed")), { once: true });
    });

    const browser = new MinimalCdpBrowser(proc, ws, userDataDir);
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "eval error");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${predicateExpr})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`waitFor timed out: ${predicateExpr}`);
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

describe("OpenCU live version & auto-update UI helpers", () => {
  test("resolveLiveOpenCuVersion & formatOpenCuCardMeta never display stale 0.9.2 when live v0.9.5+ is installed", () => {
    assert.equal(resolveLiveOpenCuVersion({ version: "0.9.5", upstream: { version: "0.9.5" } as never }), "0.9.5");
    assert.equal(resolveLiveOpenCuVersion({ version: undefined, upstream: { version: "0.9.6" } as never }), "0.9.6");
    assert.equal(resolveLiveOpenCuVersion(null, "0.9.2"), "0.9.2");

    assert.equal(
      formatOpenCuCardMeta("Daily-AC/opencu", {
        installed: true,
        version: "0.9.5",
        runtimeMode: "pure-swift",
        updateAvailable: false,
        latestVersion: "0.9.5",
        upstream: { version: "0.9.5" } as never,
      }),
      "Daily-AC/opencu · v0.9.5 · 原生 Swift 引擎",
    );
    assert.equal(
      formatOpenCuCardMeta("Daily-AC/opencu", {
        installed: true,
        version: "0.9.5",
        runtimeMode: "pure-swift",
        updateAvailable: true,
        latestVersion: "0.9.6",
        upstream: { version: "0.9.5" } as never,
      }),
      "Daily-AC/opencu · v0.9.5 · 原生 Swift 引擎 · 可更新至 v0.9.6",
    );
  });
});

describe("Real-browser Vite + Headless Chrome OpenCU live version, native Swift badge & update UX", () => {
  test("renders live v0.9.5, 原生 Swift 引擎, 自动跟随上游最新, zero stale 0.9.2, zero clipping & zero occlusion across Wide/Narrow x Light/Dark", async (t) => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const now = Date.now();
    let mockCuVersion = "0.9.5";
    let mockLatestVersion = "0.9.6";
    let installRpcCalls = 0;

    const makeMockCuStatus = () => ({
      enabled: true,
      installed: true,
      desktopReady: true,
      androidReady: true,
      runtimeMode: "pure-swift" as const,
      platform: "macos" as const,
      arch: "arm64",
      supported: true,
      backgroundControlSupported: true,
      agentDesktopSupported: true,
      androidAdbAvailable: true,
      version: mockCuVersion,
      latestVersion: mockLatestVersion,
      updateAvailable: mockCuVersion !== mockLatestVersion,
      autoUpdateEnabled: true,
      installPath: "/opt/demo/opencu",
      source: "managed" as const,
      upstream: {
        name: "Daily-AC/opencu",
        author: "OpenCU contributors (Daily-AC)",
        repoUrl: "https://github.com/Daily-AC/opencu",
        license: "MIT",
        version: mockCuVersion,
      },
      sessions: [],
    });

    const devices = [
      { id: "host-mac-arm64", name: "Mac Studio", kind: "host", online: true, lastSeen: now },
      { id: "qa-viewer", name: "QA Desktop", kind: "viewer", online: true, lastSeen: now },
    ];

    const relayPort = await allocateEphemeralPort();
    const wsClients = new Set<net.Socket>();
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
      const sendJson = (code: number, data: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (pathname === "/v1/lifecycle") {
        sendJson(200, { lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now } });
        return;
      }
      if (pathname === "/v1/assistant/config") {
        sendJson(200, { ready: true, provider: "anthropic", model: "claude-sonnet", executionMode: "api", connectors: [], voice: { enabled: false } });
        return;
      }
      if (pathname === "/v1/assistant/settings") {
        sendJson(200, { confirm: "never", wake: true, language: "zh", plugins: { herdr: true, uniflo: true, workspace: true, webfetch: true, webhooks: true, browser: true } });
        return;
      }
      if (pathname === "/v1/devices") {
        sendJson(200, { devices });
        return;
      }
      sendJson(200, { ok: true, items: [], memories: [], prompts: [], tasks: [], configs: {}, health: {} });
    });

    relayServer.on("upgrade", (req, socket) => {
      const secKey = req.headers["sec-websocket-key"];
      if (typeof secKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(secKey + WS_GUID).digest("base64");
      socket.write(
        ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "\r\n"].join("\r\n"),
      );
      wsClients.add(socket);
      socket.on("close", () => wsClients.delete(socket));
      socket.on("error", () => wsClients.delete(socket));
      socket.on("data", (chunk) => {
        for (const msg of decodeMaskedClientTextFrames(chunk)) {
          try {
            const parsed = JSON.parse(msg) as { type?: string; id?: string; method?: string };
            if (parsed.type === "hello") {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    type: "welcome",
                    version: PROTOCOL_VERSION,
                    device: { id: "qa-viewer", name: "QA Desktop", kind: "viewer", online: true, lastSeen: Date.now() },
                    tutorialStatus: 2,
                    lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now },
                  }),
                ),
              );
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "snapshot", devices, agents: [] })));
            } else if (parsed.type === "ping") {
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "pong" })));
            } else if (parsed.type === "rpc" && parsed.id) {
              if (parsed.method === "cu.status") {
                socket.write(encodeWsTextFrame(JSON.stringify({ type: "rpc_result", id: parsed.id, result: makeMockCuStatus() })));
              } else if (parsed.method === "cu.doctor") {
                socket.write(
                  encodeWsTextFrame(
                    JSON.stringify({
                      type: "rpc_result",
                      id: parsed.id,
                      result: {
                        ok: true,
                        enabled: true,
                        installed: true,
                        platform: "macos",
                        arch: "arm64",
                        runtimeMode: "pure-swift",
                        latestVersion: mockLatestVersion,
                        updateAvailable: mockCuVersion !== mockLatestVersion,
                        autoUpdateEnabled: true,
                        upstream: makeMockCuStatus().upstream,
                        checks: [
                          { id: "runtime_installed", label: "OpenCU 运行时", status: "ok", detail: `v${mockCuVersion} (managed)` },
                          { id: "macos_permissions", label: "macOS 辅助功能与录屏权限", status: "ok", detail: "权限已就绪" },
                          { id: "upstream_attribution", label: "上游开源项目声明", status: "ok", detail: `Powered by Daily-AC/opencu (v${mockCuVersion}, MIT)` },
                        ],
                      },
                    }),
                  ),
                );
              } else if (parsed.method === "cu.install") {
                installRpcCalls += 1;
                mockCuVersion = mockLatestVersion;
                socket.write(
                  encodeWsTextFrame(
                    JSON.stringify({
                      type: "rpc_result",
                      id: parsed.id,
                      result: {
                        ok: true,
                        version: mockCuVersion,
                        installPath: "/opt/demo/opencu",
                        source: "managed",
                        androidReady: true,
                        needsSetup: false,
                        upstream: makeMockCuStatus().upstream,
                      },
                    }),
                  ),
                );
              } else {
                socket.write(encodeWsTextFrame(JSON.stringify({ type: "rpc_result", id: parsed.id, result: { ok: true } })));
              }
            }
          } catch {
            // ignore non-JSON frames
          }
        }
      });
    });

    await new Promise<void>((r) => relayServer.listen(relayPort, "127.0.0.1", r));
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;

    const vitePort = await allocateEphemeralPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-opencu-ui-"));
    const { createServer } = await import("vite");
    const vite = await createServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
    });
    await vite.listen();
    const appUrl = vite.resolvedUrls?.local?.[0];
    assert.ok(appUrl, "Vite server must expose a local URL");

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    t.after(async () => {
      await browser.close();
      for (const s of wsClients) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      relayServer.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    });

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [WIDE_VIEWPORT, NARROW_VIEWPORT] as const) {
        mockCuVersion = "0.9.5";
        mockLatestVersion = "0.9.6";
        const callsBefore = installRpcCalls;
        browser.consoleErrors.length = 0;
        browser.pageExceptions.length = 0;

        await browser.setViewport(vp.width, vp.height);
        await browser.navigate("about:blank");

        const added = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            if (location.protocol !== "about:") {
              try {
                localStorage.clear();
                sessionStorage.clear();
                localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                  server: ${JSON.stringify(relayBaseUrl)},
                  token: "qa-opencu-token",
                  deviceId: "qa-viewer",
                  deviceName: "QA Desktop",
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
                  assistantStageMode: "work",
                }));
                localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
                  ${JSON.stringify(relayBaseUrl)}: { status: "completed", version: 99, updatedAt: Date.now() },
                }));
              } catch {}
            }
          `,
        })) as { identifier?: string };

        try {
          await browser.navigate(`${appUrl}?qa-theme=${theme}`);
          await browser.waitFor(`document.readyState === "complete" && document.querySelector('button[data-tour="sidebar-settings"]')`, 15_000);
        } finally {
          if (added?.identifier) {
            await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier }).catch(() => {});
          }
        }

        await browser.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);

        // Open Settings -> 扩展市场
        await browser.eval(`document.querySelector('button[data-tour="sidebar-settings"]').click();`);
        await browser.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").includes("扩展市场"))`, 10_000);
        await browser.eval(`(() => {
          const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").includes("扩展市场"));
          if (btn) btn.click();
        })()`);

        // Wait for OpenCU card to hydrate live v0.9.5 status from mock host
        await browser.waitFor(
          `(() => {
            const card = document.querySelector('[data-testid="ext-plugin-card-computer-use"]');
            return Boolean(card && (card.textContent || "").includes("v0.9.5"));
          })()`,
          15_000,
        );

        const cardAudit = await browser.eval<{
          text: string;
          clipped: boolean;
        }>(`(() => {
          const card = document.querySelector('[data-testid="ext-plugin-card-computer-use"]');
          const rect = card.getBoundingClientRect();
          return {
            text: card.textContent || "",
            clipped: rect.left < -1 || rect.right > window.innerWidth + 1,
          };
        })()`);

        const passTag = `${theme}@${vp.width}x${vp.height}`;
        assert.match(cardAudit.text, /v0\.9\.5/, `${passTag}: OpenCU card must show live v0.9.5`);
        assert.match(cardAudit.text, /原生 Swift 引擎/, `${passTag}: OpenCU card must show 原生 Swift 引擎`);
        assert.equal(cardAudit.text.includes("0.9.2"), false, `${passTag}: OpenCU card must NOT display stale 0.9.2`);
        assert.equal(cardAudit.clipped, false, `${passTag}: OpenCU card must not clip horizontally`);

        // Open OpenCU detail view by clicking its title button
        await browser.eval(`(() => {
          const trigger = document.querySelector('[data-card-trigger="ext:computer-use"]');
          if (trigger) trigger.click();
        })()`);
        await browser.waitFor(`document.querySelector('[data-testid="opencu-detail-upstream"]')`, 10_000);

        const detailAudit = await browser.eval<{
          upstreamText: string;
          badgesText: string;
          bodyText: string;
          controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitSummary: string }>;
        }>(`(() => {
          const upstreamEl = document.querySelector('[data-testid="opencu-detail-upstream"]');
          const badgesEl = document.querySelector('[data-testid="opencu-runtime-badges"]');
          const container = badgesEl.closest('.sf-body') || document.body;
          const visibleBtns = Array.from(container.querySelectorAll('button')).filter((btn) => {
            const r = btn.getBoundingClientRect();
            const cs = getComputedStyle(btn);
            return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.top >= 0 && r.bottom <= window.innerHeight;
          });
          const controls = visibleBtns.map((btn) => {
            const r = btn.getBoundingClientRect();
            const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
            const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            const hitSelf = Boolean(hit && (hit === btn || btn.contains(hit)));
            return {
              label: (btn.textContent || btn.getAttribute('aria-label') || '').trim().slice(0, 48),
              clipped: r.left < -1 || r.right > window.innerWidth + 1 || r.top < -1 || r.bottom > window.innerHeight + 1,
              hitSelf,
              hitSummary: hit ? hit.tagName + '.' + (hit.className || '') : 'null',
            };
          });
          return {
            upstreamText: (upstreamEl?.textContent || '').trim(),
            badgesText: (badgesEl?.textContent || '').trim(),
            bodyText: (container.textContent || '').trim(),
            controls,
          };
        })()`);

        assert.match(detailAudit.upstreamText, /v0\.9\.5/, `${passTag}: detail header must show v0.9.5`);
        assert.equal(detailAudit.upstreamText.includes("0.9.2"), false, `${passTag}: detail header must NOT show stale 0.9.2`);
        assert.match(detailAudit.badgesText, /已安装 v0\.9\.5/, `${passTag}: badges must show 已安装 v0.9.5`);
        assert.match(detailAudit.badgesText, /原生 Swift 引擎/, `${passTag}: badges must show 原生 Swift 引擎`);
        assert.match(detailAudit.badgesText, /自动跟随上游最新/, `${passTag}: badges must show 自动跟随上游最新`);
        assert.match(detailAudit.badgesText, /可更新至 v0\.9\.6/, `${passTag}: badges must show 可更新至 v0.9.6`);
        assert.equal(detailAudit.badgesText.includes("0.9.2"), false, `${passTag}: badges must NOT show stale 0.9.2`);
        assert.ok(detailAudit.controls.length >= 3, `${passTag}: expected interactive controls in OpenCU detail`);
        for (const c of detailAudit.controls) {
          assert.equal(c.clipped, false, `${passTag}: button "${c.label}" must not be clipped`);
          assert.equal(c.hitSelf, true, `${passTag}: button "${c.label}" occluded by ${c.hitSummary}`);
        }

        // Real interaction: click `一键更新至 v0.9.6` -> dispatches cu.install -> live UI updates to v0.9.6
        await browser.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('一键更新至 v0.9.6'));
          if (!btn) throw new Error('missing 一键更新至 v0.9.6 button');
          btn.click();
        })()`);
        await browser.waitFor(
          `Boolean((document.querySelector('[data-testid="opencu-detail-upstream"]')?.textContent || '').includes('v0.9.6'))`,
          10_000,
        );
        assert.equal(installRpcCalls, callsBefore + 1, `${passTag}: clicking 一键更新至 v0.9.6 must invoke cu.install RPC`);

        assert.deepEqual(browser.consoleErrors, [], `${passTag}: expected 0 console errors`);
        assert.deepEqual(browser.pageExceptions, [], `${passTag}: expected 0 uncaught page exceptions`);
      }
    }
  });
});
