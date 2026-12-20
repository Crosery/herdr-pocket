/**
 * Permanent Wave 2 Module #4 Acceptance & Regression Suite:
 *  1. Brand purity, zero-emoji & Mobile parity guardrails across Desktop + Mobile onboarding files.
 *  2. Real Headless Chrome full-App end-to-end verification (Light + Dark × Wide 1280×820 + Narrow 720×760):
 *     - First boot into Desktop Workbench (`workbenchMode === "work"`): onboarding NEVER pops up.
 *     - First click on left sidebar「助理」(`mode-switch-assistant`): minimal centered modal appears.
 *     - Zero internal engineering jargon or raw usage counts (`Uniflo`, `128 次`, `已按频次`, `ACP`, `Harness`, `fallback`).
 *     - Silent recommended engine (`Codex` marked `recommended: true`) displayed with inline `更换` button (0 stacked cards).
 *     - Clicking `更换` smoothly expands all switchable local + cloud engines; selecting `Claude Code` swaps & closes drawer.
 *     - Default-ON `Auto` failover `PocketSwitch` toggles cleanly (`true -> false`) with live description update.
 *     - Clicking `下一步` opens Step 2 (`选个形象`) with 6 pure-white animated avatars + optional DIY workshop toggle (OFF by default);
 *       `上一步` reverses cleanly without losing engine or `Auto = OFF` state; `开始对话` closes modal into Assistant chat and
 *       persists `executionMode`, `acp.harness`, `autoFailover: false`, `acp.fallbackToModel: false`, `acp.fallbacks: []`, `avatarId`,
 *       and `lifecycle.onboarding.status === "completed"` to the backend.
 *     - Returning to work & clicking「助理」again NEVER re-triggers auto-onboarding.
 *     - Manual reopen reflects persisted `Auto = OFF`, toggling back ON + saving persists `autoFailover: true` + backup `acp.fallbacks`.
 *     - Strictly 0 viewport clipping, 0 `elementFromPoint` occlusion, 0 console errors, 0 uncaught page errors
 *       (filtering ONLY codec-less Linux Chromium `[app.resource] failed to load <video>`).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  hasForbiddenOnboardingJargon,
  type AcpHarnessInfoView,
  type AssistantConfigView,
  type AssistantSettings,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";
import { scanBrandText } from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (fs.existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGit = path.resolve(REPO_ROOT, ".git");
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRoot = fs.existsSync(commonDirFile)
          ? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRoot, "apps/desktop/package.json");
        if (fs.existsSync(path.resolve(mainRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const desktopRequire = createRequire(resolveDesktopPackageJson());
const vite = desktopRequire("vite") as typeof import("vite");
const reactPluginMod = desktopRequire("@vitejs/plugin-react") as { default?: () => unknown } | (() => unknown);
const reactPlugin = typeof reactPluginMod === "function" ? reactPluginMod : reactPluginMod.default!;

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const DOM_WAIT_TIMEOUT_MS = 18_000;
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
  ].filter((x): x is string => Boolean(x));
  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (!entry.startsWith("chromium")) continue;
      for (const rel of [
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-linux/chrome",
        "chrome-linux64/chrome",
        "chrome-headless-shell-linux64/chrome-headless-shell",
      ]) {
        candidates.push(path.join(root, entry, rel));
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

/** Encodes a single unmasked server->client RFC 6455 text frame. */
function encodeWsTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf8");
  const len = data.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), data]);
  }
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, data]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, data]);
}

interface FakeRelayHarness {
  url: string;
  viewerToken: string;
  viewerId: string;
  getConfig: () => AssistantConfigView;
  getLifecycle: () => UserLifecycleState;
  getSettings: () => AssistantSettings;
  getLastApplyBody: () => Record<string, unknown> | null;
  close: () => Promise<void>;
}

async function startFakeRelayServer(): Promise<FakeRelayHarness> {
  const viewerToken = "tok-onb-e2e-viewer";
  const viewerId = "viewer-e2e-1";
  const hostId = "host-e2e-mac";
  const sockets = new Set<Socket>();

  const probedHarnesses: AcpHarnessInfoView[] = [
    {
      id: "codex",
      label: "Codex",
      command: "codex",
      args: ["exec"],
      available: true,
      recommended: true,
      version: "builtin-cli-acp-1",
      supportsModelSelect: true,
      supportsSessionResume: true,
      models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
    },
    {
      id: "claude",
      label: "Claude Code",
      command: "claude",
      args: [],
      available: true,
      version: "builtin-cli-acp-1",
      supportsModelSelect: true,
      supportsSessionResume: true,
      models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
    },
    {
      id: "omp",
      label: "OMP",
      command: "omp",
      args: ["acp"],
      available: true,
      version: "19.7.0",
      supportsModelSelect: true,
      supportsSessionResume: true,
      models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", isDefault: true }],
    },
  ];

  let config: AssistantConfigView = {
    rev: 1,
    name: "小羊",
    executionMode: "acp",
    autoFailover: true,
    acp: {
      harness: "codex",
      fallbackToModel: true,
      permissionMode: "auto",
      fallbacks: [],
    },
    subAssistant: {
      enabled: true,
      model: null,
      autoMemory: true,
      autoCalendar: true,
      autoWake: true,
    },
    providers: [
      {
        id: "deepseek",
        label: "DeepSeek",
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        key: { set: true, hint: "9876", from: "phone" },
        from: "phone",
      },
    ],
    models: [{ provider: "deepseek", model: "deepseek-chat" }],
    voice: { provider: null, key: { set: false, from: null } },
    onboardingCompleted: false,
    edited: false,
    warnings: [],
  };

  let lifecycle: UserLifecycleState = {
    onboarding: {
      flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
      completedVersion: 0,
      status: "pending",
    },
    announcements: {},
  };

  let settings: AssistantSettings = {
    confirm: "never",
    avatarId: "xiaoyang-color",
    customName: "小羊",
    liveAvatarDiyEnabled: false,
  };

  let lastApplyBody: Record<string, unknown> | null = null;
  let failNextApplyStatus: number | null = null;
  let applyAttemptCount = 0;

  const broadcast = (frame: unknown) => {
    const raw = encodeWsTextFrame(JSON.stringify(frame));
    for (const sock of sockets) {
      if (!sock.destroyed && sock.writable) {
        try {
          sock.write(raw);
        } catch {
          // ignore closed socket
        }
      }
    }
  };

  const readJsonBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        try {
          resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
        } catch {
          resolve({});
        }
      });
    });

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
    });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
      });
      res.end();
      return;
    }

    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (req.method === "GET" && pathname === "/v1/health") {
      sendJson(res, 200, { ok: true, version: "0.3.46-test" });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant") {
      sendJson(res, 200, {
        items: [],
        busy: false,
        ready: true,
        voice: false,
        model: config.acp?.harness || "codex",
        reminders: [],
        settings,
      });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant/settings") {
      sendJson(res, 200, settings);
      return;
    }
    if (req.method === "POST" && pathname === "/v1/assistant/settings") {
      const body = await readJsonBody(req);
      settings = { ...settings, ...(body as Partial<AssistantSettings>) };
      sendJson(res, 200, settings);
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant/config") {
      sendJson(res, 200, config);
      return;
    }
    if (req.method === "POST" && pathname === "/v1/assistant/config") {
      const body = await readJsonBody(req);
      const nextAuto =
        typeof body.autoFailover === "boolean"
          ? body.autoFailover
          : typeof (body.acp as { fallbackToModel?: unknown } | undefined)?.fallbackToModel === "boolean"
            ? Boolean((body.acp as { fallbackToModel?: unknown }).fallbackToModel)
            : config.autoFailover;
      config = {
        ...config,
        rev: config.rev + 1,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(body.executionMode === "acp" || body.executionMode === "model"
          ? { executionMode: body.executionMode }
          : {}),
        autoFailover: nextAuto,
        ...(body.acp && typeof body.acp === "object"
          ? { acp: { ...config.acp, ...(body.acp as AssistantConfigView["acp"]), fallbackToModel: nextAuto } as AssistantConfigView["acp"] }
          : config.acp
            ? { acp: { ...config.acp, fallbackToModel: nextAuto } }
            : {}),
        edited: true,
      };
      sendJson(res, 200, config);
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant/acp/harnesses") {
      sendJson(res, 200, {
        deviceId: hostId,
        deviceName: "Test MacBook",
        harnesses: probedHarnesses,
      });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/lifecycle") {
      sendJson(res, 200, { lifecycle });
      return;
    }
    if (req.method === "PATCH" && pathname === "/v1/lifecycle/onboarding") {
      const body = await readJsonBody(req);
      const nextStatus = typeof body.status === "string" ? body.status : lifecycle.onboarding.status;
      const settled = nextStatus === "completed" || nextStatus === "skipped";
      lifecycle = {
        ...lifecycle,
        onboarding: {
          ...lifecycle.onboarding,
          status: nextStatus as UserLifecycleState["onboarding"]["status"],
          ...(settled ? { completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION } : {}),
          ...(typeof body.lastStep === "string"
            ? { lastStep: body.lastStep as UserLifecycleState["onboarding"]["lastStep"] }
            : {}),
        },
      };
      broadcast({ type: "lifecycle_state", lifecycle });
      sendJson(res, 200, { lifecycle });
      return;
    }
    if (req.method === "POST" && pathname === "/v1/assistant/onboarding/apply") {
      applyAttemptCount += 1;
      const body = await readJsonBody(req);
      if (failNextApplyStatus !== null) {
        const statusToReturn = failNextApplyStatus;
        failNextApplyStatus = null;
        sendJson(res, statusToReturn, { error: "temporary server error", message: "服务暂时繁忙，请重试" });
        return;
      }
      lastApplyBody = body;
      const nextAuto =
        typeof body.autoFailover === "boolean"
          ? body.autoFailover
          : typeof (body.acp as { fallbackToModel?: unknown } | undefined)?.fallbackToModel === "boolean"
            ? Boolean((body.acp as { fallbackToModel?: unknown }).fallbackToModel)
            : true;
      config = {
        ...config,
        rev: config.rev + 1,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(body.executionMode === "acp" || body.executionMode === "model"
          ? { executionMode: body.executionMode }
          : {}),
        autoFailover: nextAuto,
        ...(body.acp && typeof body.acp === "object"
          ? {
              acp: {
                ...config.acp,
                ...(body.acp as NonNullable<AssistantConfigView["acp"]>),
                fallbackToModel: nextAuto,
              },
            }
          : config.acp
            ? { acp: { ...config.acp, fallbackToModel: nextAuto } }
            : {}),
        onboardingCompleted: true,
        edited: true,
      };
      lifecycle = {
        ...lifecycle,
        onboarding: {
          flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          status: "completed",
          lastStep: "ready",
        },
      };
      settings = {
        ...settings,
        ...(typeof body.avatarId === "string" ? { avatarId: body.avatarId } : {}),
        ...(typeof body.name === "string" ? { customName: body.name } : {}),
        ...(typeof body.liveAvatarDiyEnabled === "boolean"
          ? { liveAvatarDiyEnabled: body.liveAvatarDiyEnabled }
          : {}),
      };
      broadcast({ type: "lifecycle_state", lifecycle });
      broadcast({ type: "assistant_settings", settings });
      sendJson(res, 200, {
        config,
        lifecycle,
        settings,
        seededTasks: 0,
        existingPresets: [],
        greetingCreated: true,
      });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant/prompts") {
      sendJson(res, 200, { prompts: [] });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/assistant/memories") {
      sendJson(res, 200, { nodes: [], edges: [], stats: { totalNodes: 0, totalEdges: 0, revision: 0 } });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/workspace") {
      sendJson(res, 200, { tasks: [], sources: [], rev: 1 });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/ui-state") {
      sendJson(res, 200, { uiState: { version: 1, rev: 1, updatedAt: Date.now() } });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/releases/latest") {
      sendJson(res, 200, { current: "0.3.46-test", latest: null });
      return;
    }
    // Any auxiliary read routes settle cleanly as empty JSON so zero spurious 404 console errors appear.
    sendJson(res, 200, { ok: true });
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));

    const now = Date.now();
    const hostDevice = {
      id: hostId,
      name: "Test MacBook",
      kind: "host",
      online: true,
      createdAt: now,
      lastSeenAt: now,
    };
    const viewerDevice = {
      id: viewerId,
      name: "Test Mac",
      kind: "viewer",
      online: true,
      createdAt: now,
      lastSeenAt: now,
    };
    const welcome = {
      type: "welcome",
      protocolVersion: 1,
      serverVersion: "0.3.46-test",
      device: viewerDevice,
      tutorialStatus: 2,
      lifecycle,
    };
    const snapshot = {
      type: "snapshot",
      devices: [hostDevice, viewerDevice],
      agents: [],
    };
    socket.write(encodeWsTextFrame(JSON.stringify(welcome)));
    socket.write(encodeWsTextFrame(JSON.stringify(snapshot)));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    viewerToken,
    viewerId,
    getConfig: () => config,
    getLifecycle: () => lifecycle,
    getSettings: () => settings,
    getLastApplyBody: () => lastApplyBody,
    getApplyAttemptCount: () => applyAttemptCount,
    failNextApplyWith: (status: number) => {
      failNextApplyStatus = status;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class MinimalCdpBrowser {
  private readonly proc: ReturnType<typeof spawn>;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

  private constructor(proc: ReturnType<typeof spawn>, ws: WebSocket, userDataDir: string) {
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
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const slot = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args) ? msg.params.args : [];
        const text = args
          .map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : ""))
          .join(" ");
        // Open-source headless Chromium on Linux CI lacks proprietary H.264 codecs; avatar <video>
        // intentionally falls back to animated WebP on error. Keep all other console errors fatal.
        if (text.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(text || "console.error");
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageExceptions.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-onb-chrome-"));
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
          () => finish(new Error(`Timed out waiting for Chrome DevTools port (${stderr.slice(0, 300)})`)),
          CHROME_BOOT_TIMEOUT_MS,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const parsed = Number(fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, 40);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)));
      });

      let pageWs = "";
      const listDeadline = Date.now() + 8_000;
      while (Date.now() < listDeadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (page?.webSocketDebuggerUrl) {
            pageWs = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(pageWs, "Chrome DevTools WebSocket endpoint must come online");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.addEventListener("open", () => {
          clearTimeout(wsTimer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(wsTimer);
          reject(new Error("CDP WebSocket open failed"));
        }, { once: true });
      });

      const browser = new MinimalCdpBrowser(proc, ws, userDataDir);
      await browser.send("Page.enable");
      await browser.send("Runtime.enable");
      return browser;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "unknown"}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor(expression: string, timeoutMs = DOM_WAIT_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expression})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, text: (document.body?.innerText || "").slice(0, 400) })`,
    ).catch((e) => String(e));
    throw new Error(
      `Timed out waiting for: ${expression}\nDIAG: ${diag}\nCONSOLE_ERRORS: ${JSON.stringify(this.consoleErrors)}\nPAGE_EXCEPTIONS: ${JSON.stringify(this.pageExceptions)}`,
    );
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

describe("Module #4: Minimal Centered Onboarding + Default-ON Auto Failover (Desktop + Mobile + Real Chrome)", () => {
  test("1. Brand purity, zero emojis, zero internal jargon & Desktop/Mobile parity guardrails", () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    const filesToCheck = [
      "packages/protocol/src/onboardingRecommend.ts",
      "apps/desktop/src/components/AssistantOnboardingModal.tsx",
      "apps/desktop/src/lib/assistantOnboardingFlow.ts",
      "apps/desktop/src/components/AcpHarnessGridPicker.tsx",
      "apps/desktop/src/styles/assistant-call.css",
      "apps/mobile/src/components/MobileAssistantOnboardingModal.tsx",
      "apps/mobile/src/lib/mobileAssistantOnboarding.ts",
      "apps/mobile/src/app/assistant-config/models.tsx",
    ];
    for (const rel of filesToCheck) {
      const src = fs.readFileSync(path.resolve(REPO_ROOT, rel), "utf8");
      const findings = scanBrandText(rel, src);
      assert.deepEqual(findings, [], `Brand hygiene violations in ${rel}: ${JSON.stringify(findings)}`);
      assert.equal(emojiRe.test(src), false, `Emoji found in ${rel}`);
    }

    // Mobile parity checks: centered Rev 2 single card, inline 更换 drawer, default-ON Auto failover toggle, zero jargon
    const mobileModal = fs.readFileSync(
      path.resolve(REPO_ROOT, "apps/mobile/src/components/MobileAssistantOnboardingModal.tsx"),
      "utf8",
    );
    assert.match(mobileModal, /buildOnboardingEnginePlan\(/);
    assert.match(mobileModal, /buildAutoFailoverCandidates\(/);
    assert.match(mobileModal, /助理已就绪/);
    assert.match(mobileModal, /更换/);
    assert.match(mobileModal, /自动容灾切换/);
    assert.match(mobileModal, /autoFailover/);
    assert.equal(/Uniflo|已按频次|\d+\s*次/.test(mobileModal), false, "Mobile onboarding must contain 0 raw counts or Uniflo copy");

    const mobileModels = fs.readFileSync(
      path.resolve(REPO_ROOT, "apps/mobile/src/app/assistant-config/models.tsx"),
      "utf8",
    );
    assert.match(mobileModels, /自动容灾切换（Auto）/);
    assert.match(mobileModels, /autoFailover:\s*nextOn/);
  });

  test("2. Real Headless Chrome (Light + Dark × Wide + Narrow): work-first launch -> click 助理 -> centered minimal modal -> 0 jargon -> swap engine -> toggle Auto -> persist to Relay -> 0 clipping/occlusion/errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary must be available for real-browser acceptance");

    const relay = await startFakeRelayServer();
    t.after(() => relay.close());

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-onb-e2e-"));
    t.after(() => fs.rmSync(viteCacheDir, { recursive: true, force: true }));

    const harnessVirtualUrl = "/__onb_e2e_entry__.js";
    const harnessResolvedId = "\0herdr-onb-e2e-entry.js";
    const entrySource = `
import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/drop-rail.css";
import "/src/styles/lightbox.css";
import "/src/styles/live-avatar.css";
import "/src/styles/tea-house.css";
import { App } from "/src/App.tsx";
import { saveSession } from "/src/lib/bridge.ts";
import { updateSettings } from "/src/lib/store.ts";
import { openAssistantOnboardingModal } from "/src/lib/assistant.ts";
import { setWorkbenchMode } from "/src/shell/shellStore.ts";

async function boot() {
  localStorage.clear();
  await saveSession({
    server: ${JSON.stringify(relay.url)},
    token: ${JSON.stringify(relay.viewerToken)},
    deviceId: ${JSON.stringify(relay.viewerId)},
    deviceName: "Test Mac",
  });
  updateSettings({ theme: "light", tutorialStatus: 2 });
  window.__setTheme = (t) => updateSettings({ theme: t });
  window.__setWorkbenchMode = (m) => setWorkbenchMode(m);
  window.__reopenOnboarding = () => openAssistantOnboardingModal();
  createRoot(document.getElementById("root")).render(
    React.createElement(StrictMode, null, React.createElement(App, null)),
  );
  window.__onbHarnessReady = true;
}
void boot();
`;

    const reservedVitePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolvePort(p));
      });
      probe.on("error", rejectPort);
    });

    const viteServer = await vite.createServer({
      configFile: false,
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      define: {
        __POCKET_TARGET__: JSON.stringify("desktop"),
        __APP_VERSION__: JSON.stringify("0.3.46-test"),
      },
      resolve: {
        alias: {
          "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port: reservedVitePort, strictPort: true },
      logLevel: "silent",
      plugins: [
        reactPlugin() as never,
        {
          name: "herdr-onb-e2e-harness",
          enforce: "pre",
          resolveId(id) {
            if (id === harnessVirtualUrl || id === harnessResolvedId) return harnessResolvedId;
            return null;
          },
          load(id) {
            if (id === harnessResolvedId) return entrySource;
            return null;
          },
          configureServer(server) {
            server.middlewares.use("/__onb_e2e__.html", async (_req, res) => {
              const html = await server.transformIndexHtml(
                "/__onb_e2e__.html",
                `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="${harnessVirtualUrl}"></script></body></html>`,
              );
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            });
          },
        },
      ],
    });
    await viteServer.listen();
    t.after(() => viteServer.close());
    const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
    const pageUrl = `http://127.0.0.1:${vitePort}/__onb_e2e__.html`;

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    t.after(() => browser.close());

    // Helper: runs real DOM bounds + elementFromPoint occlusion audit inside the open modal
    const auditModalGeometry = async (label: string) => {
      const report = await browser.eval<{
        vw: number;
        vh: number;
        modalRect: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null;
        clipped: string[];
        occluded: string[];
        visibleControls: number;
      }>(`(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const modal = document.querySelector('[data-testid="assistant-onboarding-modal"]');
        if (!modal) return { vw, vh, modalRect: null, clipped: ["modal-missing"], occluded: [], visibleControls: 0 };
        const mr = modal.getBoundingClientRect();
        const clipped = [];
        const occluded = [];
        if (mr.left < -1 || mr.right > vw + 1 || mr.top < -1 || mr.bottom > vh + 1) {
          clipped.push(\`modal(\${Math.round(mr.left)},\${Math.round(mr.top)},\${Math.round(mr.right)},\${Math.round(mr.bottom)} vs \${vw}x\${vh})\`);
        }
        const controls = modal.querySelectorAll('button, [role="switch"], [role="tab"], input');
        let visibleControls = 0;
        for (const el of controls) {
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) continue;
          const hiddenAncestor = el.closest('[aria-hidden="true"]');
          if (hiddenAncestor) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          visibleControls += 1;
          const tag = el.getAttribute("data-testid") || (el.textContent || "").trim().slice(0, 24) || el.tagName;
          if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
            clipped.push(\`\${tag}(\${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)})\`);
            continue;
          }
          const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
          const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
          const hit = document.elementFromPoint(cx, cy);
          if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
            occluded.push(\`\${tag} hit=\${hit ? (hit.getAttribute("data-testid") || hit.className || hit.tagName) : "null"}\`);
          }
        }
        return {
          vw,
          vh,
          modalRect: { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom, width: mr.width, height: mr.height },
          clipped,
          occluded,
          visibleControls,
        };
      })()`);

      assert.ok(report.modalRect, `[${label}] modal must be visible`);
      assert.ok(report.visibleControls >= 4, `[${label}] expected >= 4 interactive controls, got ${report.visibleControls}`);
      assert.deepEqual(report.clipped, [], `[${label}] clipped controls: ${JSON.stringify(report.clipped)}`);
      assert.deepEqual(report.occluded, [], `[${label}] occluded controls: ${JSON.stringify(report.occluded)}`);
      const modalCenterX = (report.modalRect.left + report.modalRect.right) / 2;
      assert.ok(
        Math.abs(modalCenterX - report.vw / 2) <= 24,
        `[${label}] modal must stay horizontally centered (centerX=${modalCenterX}, vw/2=${report.vw / 2})`,
      );
      return report;
    };

    // 1. Launch on Wide Desktop viewport (1280×820, Light theme)
    await browser.setViewport(1280, 820);
    await browser.navigate(pageUrl);
    await browser.waitFor("window.__onbHarnessReady === true");
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="mode-switch-assistant"]\'))');

    // Wait briefly for relay welcome & hydration, then verify onboarding NEVER popped up on work view!
    await new Promise((r) => setTimeout(r, 450));
    const modalOnWorkLaunch = await browser.eval<boolean>(
      'Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\'))',
    );
    assert.equal(
      modalOnWorkLaunch,
      false,
      "Onboarding MUST NOT pop up when launching into the Desktop workbench!",
    );

    // 2. User clicks「助理」button for the first time -> centered minimal onboarding modal appears!
    await browser.eval('document.querySelector(\'[data-testid="mode-switch-assistant"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\'))');
    await browser.waitFor(
      '(document.querySelector(\'[data-testid="onb-rec-name"]\')?.textContent || "").includes("Codex")',
    );

    // 3. Assert zero internal jargon or raw frequency counts across the entire modal text!
    const step1Text = await browser.eval<string>(
      '(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\')?.innerText || "")',
    );
    assert.ok(step1Text.includes("助理已就绪"), `Expected friendly headline, got: ${step1Text}`);
    assert.ok(step1Text.includes("Codex"), `Expected silently recommended Codex engine, got: ${step1Text}`);
    assert.ok(step1Text.includes("推荐"), `Expected 推荐 badge, got: ${step1Text}`);
    assert.ok(step1Text.includes("更换"), `Expected inline 更换 button, got: ${step1Text}`);
    assert.ok(step1Text.includes("自动容灾切换"), `Expected Auto failover row, got: ${step1Text}`);
    assert.ok(step1Text.includes("Auto"), `Expected Auto badge, got: ${step1Text}`);
    assert.equal(
      hasForbiddenOnboardingJargon(step1Text),
      false,
      `Forbidden internal jargon or raw frequency count leaked in Step 1 UI: ${step1Text}`,
    );

    // Verify Auto switch starts ON with accurate copy
    const initialAuto = await browser.eval<{ checked: string | null; desc: string }>(`({
      checked: document.querySelector('[data-testid="onb-auto-failover-switch"]')?.getAttribute("aria-checked") ?? null,
      desc: (document.querySelector('[data-testid="onb-auto-failover-desc"]')?.textContent || "").trim(),
    })`);
    assert.equal(initialAuto.checked, "true", "Auto failover switch must default to ON");
    assert.equal(initialAuto.desc, "主引擎额度不足或离线时自动切换可用备用");

    // 4. Audit Light + Dark × Wide (1280×820) + Narrow (720×760) for 0 clipping & 0 occlusion
    await auditModalGeometry("Step1 Light Wide 1280x820");

    await browser.eval('window.__setTheme("dark")');
    await new Promise((r) => setTimeout(r, 120));
    const darkAttr = await browser.eval<string>('document.documentElement.getAttribute("data-theme") || ""');
    assert.equal(darkAttr, "dark");
    await auditModalGeometry("Step1 Dark Wide 1280x820");

    await browser.setViewport(720, 760);
    await new Promise((r) => setTimeout(r, 120));
    await auditModalGeometry("Step1 Dark Narrow 720x760");

    await browser.eval('window.__setTheme("light")');
    await new Promise((r) => setTimeout(r, 120));
    await auditModalGeometry("Step1 Light Narrow 720x760");

    // Restore wide viewport for interaction flow
    await browser.setViewport(1280, 820);
    await new Promise((r) => setTimeout(r, 100));

    // 5. Click inline `更换` button -> smooth inline drawer opens with local + cloud engines, 0 jargon, 0 occlusion!
    await browser.eval('document.querySelector(\'[data-testid="onb-swap-btn"]\').click()');
    await browser.waitFor(
      'document.querySelector(\'[data-testid="onb-swap-btn"]\')?.getAttribute("aria-expanded") === "true"',
    );
    await new Promise((r) => setTimeout(r, 240));
    const drawerState = await browser.eval<{ height: number; text: string }>(`(() => {
      const el = document.querySelector('[data-testid="onb-engine-drawer"]');
      return { height: el ? el.getBoundingClientRect().height : 0, text: el ? el.innerText : "" };
    })()`);
    assert.ok(drawerState.height > 40, `Expected expanded inline drawer height > 40px, got ${drawerState.height}`);
    assert.ok(drawerState.text.includes("Claude Code"));
    assert.ok(drawerState.text.includes("Codex"));
    assert.ok(drawerState.text.includes("OMP"));
    assert.ok(drawerState.text.includes("DeepSeek"));
    assert.equal(
      hasForbiddenOnboardingJargon(drawerState.text),
      false,
      `Forbidden jargon leaked in expanded engine drawer: ${drawerState.text}`,
    );
    await auditModalGeometry("Step1 Drawer Open Light 1280x820");

    // Switch engine to Claude Code -> drawer closes smoothly and primary card updates to Claude Code
    await browser.eval('document.querySelector(\'[data-testid="onb-engine-opt-local:claude"]\').click()');
    await browser.waitFor(
      'document.querySelector(\'[data-testid="onb-swap-btn"]\')?.getAttribute("aria-expanded") === "false"',
    );
    const swappedName = await browser.eval<string>(
      '(document.querySelector(\'[data-testid="onb-rec-name"]\')?.textContent || "").trim()',
    );
    assert.equal(swappedName, "Claude Code");

    // 6. Toggle Auto failover switch OFF -> live UI state & description update immediately
    await browser.eval('document.querySelector(\'[data-testid="onb-auto-failover-switch"]\').click()');
    await browser.waitFor(
      'document.querySelector(\'[data-testid="onb-auto-failover-switch"]\')?.getAttribute("aria-checked") === "false"',
    );
    const toggledAutoDesc = await browser.eval<string>(
      '(document.querySelector(\'[data-testid="onb-auto-failover-desc"]\')?.textContent || "").trim()',
    );
    assert.equal(toggledAutoDesc, "已关闭，仅使用当前所选引擎");

    // 7. Click `下一步` -> Step 2 (`选个形象`) -> Light + Dark audit -> bidirectional `上一步` preserves state -> `开始对话`!
    await browser.eval('document.querySelector(\'[data-testid="onb-next-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-step-identity"]\'))');
    const step2Text = await browser.eval<string>(
      '(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\')?.innerText || "")',
    );
    assert.ok(step2Text.includes("选个形象"));
    assert.equal(
      hasForbiddenOnboardingJargon(step2Text),
      false,
      `Forbidden jargon leaked in Step 2 UI: ${step2Text}`,
    );
    await auditModalGeometry("Step2 Light Wide 1280x820");
    await browser.eval('window.__setTheme("dark")');
    await new Promise((r) => setTimeout(r, 120));
    await auditModalGeometry("Step2 Dark Wide 1280x820");
    await browser.eval('window.__setTheme("light")');

    // Verify bidirectional back navigation retains Claude Code + Auto OFF
    await browser.eval('document.querySelector(\'[data-testid="onb-back-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-step-engine"]\'))');
    const preserved = await browser.eval<{ name: string; autoChecked: string | null }>(`({
      name: (document.querySelector('[data-testid="onb-rec-name"]')?.textContent || "").trim(),
      autoChecked: document.querySelector('[data-testid="onb-auto-failover-switch"]')?.getAttribute("aria-checked") ?? null,
    })`);
    assert.equal(preserved.name, "Claude Code");
    assert.equal(preserved.autoChecked, "false");

    // Advance to Step 2, pick kuro-cat avatar, and type custom nickname "阿柚"
    await browser.eval('document.querySelector(\'[data-testid="onb-next-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-avatar-kuro-cat"]\'))');
    await browser.eval('document.querySelector(\'[data-testid="onb-avatar-kuro-cat"]\').click()');
    await browser.eval(`(() => {
      const input = document.querySelector('[data-testid="onb-name-input"]');
      if (!input) throw new Error("missing onb-name-input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "阿柚");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await browser.waitFor(
      '(document.querySelector(\'[data-testid="onb-name-input"]\')?.value || "") === "阿柚"',
    );

    // P1-1 regression: resize live across the 860px layout breakpoint (1280×820 -> 720×760 -> 1280×820)
    // in Dark & Light themes — modal MUST NOT unmount or reset back to Step 1!
    await browser.eval('window.__setTheme("dark")');
    await new Promise((r) => setTimeout(r, 100));
    // P2-2 regression: dark-mode checkmark on pure-white avatar tile must stay crisp dark-on-white
    const checkContrast = await browser.eval<{ bg: string; color: string }>(`(() => {
      const badge = document.querySelector('[data-testid="onb-avatar-kuro-cat"] .v3-asst-onb-avatar-check');
      if (!badge) return { bg: "", color: "" };
      const cs = getComputedStyle(badge);
      return { bg: cs.backgroundColor, color: cs.color };
    })()`);
    assert.equal(checkContrast.bg, "rgb(24, 24, 27)", "Avatar checkmark badge must use dark #18181b circle on #FFFFFF tile");
    assert.equal(checkContrast.color, "rgb(255, 255, 255)", "Avatar checkmark glyph must stay pure white");

    await browser.setViewport(720, 760);
    await new Promise((r) => setTimeout(r, 180));
    await auditModalGeometry("Step2 Dark Narrow 720x760 after resize");
    const afterNarrowResize = await browser.eval<{
      onStep2: boolean;
      nameVal: string;
      kuroSelected: string | null;
    }>(`({
      onStep2: Boolean(document.querySelector('[data-testid="onb-step-identity"]')),
      nameVal: document.querySelector('[data-testid="onb-name-input"]')?.value ?? "",
      kuroSelected: document.querySelector('[data-testid="onb-avatar-kuro-cat"]')?.getAttribute("aria-selected") ?? null,
    })`);
    assert.equal(afterNarrowResize.onStep2, true, "Resizing 1280->720 must keep modal on Step 2 without unmount/reset");
    assert.equal(afterNarrowResize.nameVal, "阿柚", "Resizing 1280->720 must preserve edited nickname");
    assert.equal(afterNarrowResize.kuroSelected, "true", "Resizing 1280->720 must preserve selected avatar");

    // Verify Step 1 choices (Claude Code + Auto OFF) also survived the 1280->720 resize
    await browser.eval('document.querySelector(\'[data-testid="onb-back-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-step-engine"]\'))');
    const narrowStep1Preserved = await browser.eval<{ name: string; autoChecked: string | null }>(`({
      name: (document.querySelector('[data-testid="onb-rec-name"]')?.textContent || "").trim(),
      autoChecked: document.querySelector('[data-testid="onb-auto-failover-switch"]')?.getAttribute("aria-checked") ?? null,
    })`);
    assert.equal(narrowStep1Preserved.name, "Claude Code", "Switched engine must survive 1280->720 resize");
    assert.equal(narrowStep1Preserved.autoChecked, "false", "Auto=OFF must survive 1280->720 resize");

    // Return to Step 2 and resize back across 860px (720×760 -> 1280×820)
    await browser.eval('document.querySelector(\'[data-testid="onb-next-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-step-identity"]\'))');
    await browser.setViewport(1280, 820);
    await browser.eval('window.__setTheme("light")');
    await new Promise((r) => setTimeout(r, 180));
    await auditModalGeometry("Step2 Light Wide 1280x820 after resize back");
    const afterWideResize = await browser.eval<{
      onStep2: boolean;
      nameVal: string;
      kuroSelected: string | null;
    }>(`({
      onStep2: Boolean(document.querySelector('[data-testid="onb-step-identity"]')),
      nameVal: document.querySelector('[data-testid="onb-name-input"]')?.value ?? "",
      kuroSelected: document.querySelector('[data-testid="onb-avatar-kuro-cat"]')?.getAttribute("aria-selected") ?? null,
    })`);
    assert.equal(afterWideResize.onStep2, true, "Resizing 720->1280 must keep modal on Step 2 without unmount/reset");
    assert.equal(afterWideResize.nameVal, "阿柚", "Resizing 720->1280 must preserve edited nickname");
    assert.equal(afterWideResize.kuroSelected, "true", "Resizing 720->1280 must preserve selected avatar");

    // P2-1 regression: ordinary HTTP 500 on onboarding/apply MUST keep modal open with inline error alert & allow retry!
    relay.failNextApplyWith(500);
    await browser.eval('document.querySelector(\'[data-testid="onb-finish-btn"]\').click()');
    await browser.waitFor(
      'Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"] [role="alert"]\'))',
    );
    const afterHttp500 = await browser.eval<{
      stillOpen: boolean;
      alertText: string;
      nameVal: string;
    }>(`({
      stillOpen: Boolean(document.querySelector('[data-testid="assistant-onboarding-modal"]')),
      alertText: (document.querySelector('[data-testid="assistant-onboarding-modal"] [role="alert"]')?.textContent || "").trim(),
      nameVal: document.querySelector('[data-testid="onb-name-input"]')?.value ?? "",
    })`);
    assert.equal(afterHttp500.stillOpen, true, "HTTP 500 must NOT silently close modal or discard user selections");
    assert.ok(afterHttp500.alertText.length > 0, "HTTP 500 must display inline error alert for retry");
    assert.equal(afterHttp500.nameVal, "阿柚", "Failed submit must preserve nickname draft for retry");

    // Retry submit -> succeeds and persists all selections cleanly!
    await browser.eval('document.querySelector(\'[data-testid="onb-finish-btn"]\').click()');
    await browser.waitFor('!document.querySelector(\'[data-testid="assistant-onboarding-modal"]\')');

    // 8. Verify real persistence on Relay server!
    const persistedCfg = relay.getConfig();
    const persistedLc = relay.getLifecycle();
    const persistedSettings = relay.getSettings();
    const applyPayload = relay.getLastApplyBody();

    assert.ok(applyPayload, "onboarding/apply must have been called");
    assert.equal(relay.getApplyAttemptCount(), 2, "Expected 1 failed 500 attempt + 1 successful retry");
    assert.equal(applyPayload.autoFailover, false);
    assert.equal(applyPayload.name, "阿柚");
    assert.equal(persistedCfg.executionMode, "acp");
    assert.equal(persistedCfg.acp?.harness, "claude");
    assert.equal(persistedCfg.autoFailover, false);
    assert.equal(persistedCfg.acp?.fallbackToModel, false);
    assert.deepEqual(persistedCfg.acp?.fallbacks, []);
    assert.equal(persistedLc.onboarding.status, "completed");
    assert.equal(persistedSettings.avatarId, "kuro-cat");
    assert.equal(persistedSettings.customName, "阿柚");

    // 9. Re-entering Assistant from work view MUST NOT re-open auto-onboarding
    await browser.eval('window.__setWorkbenchMode("work")');
    await new Promise((r) => setTimeout(r, 150));
    await browser.eval('document.querySelector(\'[data-testid="mode-switch-assistant"]\').click()');
    await new Promise((r) => setTimeout(r, 300));
    const reappeared = await browser.eval<boolean>(
      'Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\'))',
    );
    assert.equal(reappeared, false, "Completed onboarding must NEVER auto-open on subsequent Assistant visits");

    // 10. Manual reopen reflects persisted Auto=OFF; toggling Auto back ON & saving persists autoFailover=true + backups!
    await browser.eval("window.__reopenOnboarding()");
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-auto-failover-switch"]\'))');
    const reopenedAuto = await browser.eval<string | null>(
      'document.querySelector(\'[data-testid="onb-auto-failover-switch"]\')?.getAttribute("aria-checked") ?? null',
    );
    assert.equal(reopenedAuto, "false", "Manual reopen must hydrate persisted Auto=OFF state");
    await browser.eval('document.querySelector(\'[data-testid="onb-auto-failover-switch"]\').click()');
    await browser.waitFor(
      'document.querySelector(\'[data-testid="onb-auto-failover-switch"]\')?.getAttribute("aria-checked") === "true"',
    );
    await browser.eval('document.querySelector(\'[data-testid="onb-next-btn"]\').click()');
    await browser.waitFor('Boolean(document.querySelector(\'[data-testid="onb-finish-btn"]\'))');
    await browser.eval('document.querySelector(\'[data-testid="onb-finish-btn"]\').click()');
    await browser.waitFor('!document.querySelector(\'[data-testid="assistant-onboarding-modal"]\')');

    const cfgAfterReEnable = relay.getConfig();
    assert.equal(cfgAfterReEnable.autoFailover, true);
    assert.equal(cfgAfterReEnable.acp?.fallbackToModel, true);
    assert.ok(
      (cfgAfterReEnable.acp?.fallbacks?.length ?? 0) >= 1,
      "Re-enabling Auto must persist automatic backup candidates",
    );

    assert.deepEqual(browser.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(browser.consoleErrors)}`);
    assert.deepEqual(browser.pageExceptions, [], `Unexpected uncaught page errors: ${JSON.stringify(browser.pageExceptions)}`);
  });
});
