#!/usr/bin/env node
/**
 * Real-browser headless Chromium E2E walkthrough, geometry/occlusion verifier,
 * Light & Dark screenshot capturer, and H.264 MP4 video recorder for the
 * 3-step Assistant Onboarding + Local ACP Agent Harness + Server Lifecycle State flow.
 *
 * Boots a REAL local Relay (SQLite) + REAL connected virtual Host WS + production
 * `apps/desktop/dist` bundle, drives every step via real mouse & keyboard events,
 * asserts zero viewport clipping, zero elementFromPoint occlusion, zero console/page
 * errors, zero 404 toasts, and verifies persistence across a full browser reload.
 */
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { Relay } from "../../apps/relay/src/server.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEFAULT_DIST = join(REPO_ROOT, "apps/desktop/dist");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("No Chrome/Chromium binary found for onboarding walkthrough recording");
}

function startStaticServer(distDir: string): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0] || "/";
      let filePath = join(distDir, urlPath === "/" ? "index.html" : urlPath);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(distDir, "index.html");
      }
      const ext = extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(readFileSync(filePath));
    });
    server.on("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectServer(new Error("Unexpected server address"));
        return;
      }
      resolveServer({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function waitForWsEndpoint(port: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      /* retrying */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for headless Chrome DevTools WebSocket");
}

class CdpClient {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
        return;
      }
      if (msg.method === "Runtime.consoleAPICalled") {
        const type = msg.params?.type;
        if (type === "error") {
          const text = (msg.params?.args ?? [])
            .map((a: any) => a.value ?? a.description ?? "")
            .join(" ");
          if (text) this.consoleErrors.push(text);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        this.pageExceptions.push(d?.exception?.description || d?.text || "uncaught exception");
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "eval error");
    }
    return r.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* noop */
    }
  }
}

function connectVirtualHost(relayPort: number, token: string, hostId: string): Promise<WebSocket> {
  return new Promise((resolveHost, rejectHost) => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.once("error", rejectHost);
    ws.once("open", () => {
      ws.send(JSON.stringify({ type: "hello", platform: "darwin", appVersion: "0.3.42", sources: ["hc"] }));
      ws.send(
        JSON.stringify({
          type: "agents",
          agents: [
            {
              key: `${hostId}/hc:api-server`,
              deviceId: hostId,
              localId: "hc:api-server",
              source: "hc",
              harness: "claude",
              isShell: false,
              status: "working",
              title: "API 网关性能优化",
              where: "backend / main",
              updatedAt: Date.now(),
            },
            {
              key: `${hostId}/hc:web-ui`,
              deviceId: hostId,
              localId: "hc:web-ui",
              source: "hc",
              harness: "codex",
              isShell: false,
              status: "idle",
              title: "桌面端界面打磨",
              where: "desktop / main",
              updatedAt: Date.now() - 60_000,
            },
          ],
        }),
      );
      resolveHost(ws);
    });
    ws.on("message", (raw) => {
      let frame: any;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame?.type !== "rpc") return;
      if (frame.method === "acp.harnesses") {
        ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: frame.id,
            result: {
              harnesses: [
                { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, version: "2.1.12", supportsModelSelect: true, supportsSessionResume: true },
                { id: "codex", label: "Codex", command: "codex", args: ["exec"], available: true, version: "0.45.0", supportsModelSelect: true, supportsSessionResume: true },
                { id: "omp", label: "OMP", command: "omp", args: ["acp"], available: true, version: "19.7.0", supportsModelSelect: true, supportsSessionResume: true },
                { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"], available: true, version: "1.3.2", supportsModelSelect: true, supportsSessionResume: true },
                { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], available: true, version: "0.28.0", supportsModelSelect: true, supportsSessionResume: true },
                { id: "cursor", label: "Cursor", command: "cursor-agent", args: ["acp"], available: false, supportsModelSelect: false, supportsSessionResume: false },
                { id: "kimi", label: "Kimi CLI", command: "kimi", args: ["acp"], available: false, supportsModelSelect: false, supportsSessionResume: false },
              ],
            },
          }),
        );
        return;
      }
      if (frame.method === "acp.models") {
        const harness = String(frame.params?.harness || "claude");
        const catalog: Record<string, Array<{ id: string; label: string; isDefault?: boolean }>> = {
          claude: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true },
            { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
            { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
          ],
          codex: [
            { id: "gpt-5.4", label: "GPT-5.4", isDefault: true },
            { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
            { id: "o3", label: "o3" },
          ],
          omp: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true },
            { id: "gpt-5.4", label: "GPT-5.4" },
          ],
          opencode: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
          gemini: [
            { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", isDefault: true },
            { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
          ],
        };
        ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: frame.id,
            result: { harness, models: catalog[harness] ?? [] },
          }),
        );
        return;
      }
      if (frame.method === "spaces.list") {
        ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result: { spaces: [] } }));
        return;
      }
      if (frame.method === "host.info") {
        ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: frame.id,
            result: { name: "MacBook Pro", platform: "darwin", sources: ["hc"], version: "0.3.42", tools: {} },
          }),
        );
        return;
      }
      if (frame.method === "portal.list") {
        ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result: { items: [] } }));
        return;
      }
      if (frame.method === "host.quotas") {
        ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result: { accounts: [], groups: [], updatedAt: Date.now() } }));
        return;
      }
      if (frame.method === "restore.settings.get") {
        ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result: { autoResume: true, autoResumeMode: "working", autoContinueOnRestart: false } }));
        return;
      }
      ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result: {} }));
    });
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: "string", default: DEFAULT_DIST },
      "out-video": { type: "string", required: true },
      "out-screenshots": { type: "string", required: true },
    },
  });

  const distDir = resolve(values.dist);
  const outVideo = resolve(values["out-video"]!);
  const outShots = resolve(values["out-screenshots"]!);
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`Missing production desktop dist at ${distDir}; run pnpm --dir apps/desktop build first`);
  }
  mkdirSync(outShots, { recursive: true });
  mkdirSync(resolve(outVideo, ".."), { recursive: true });

  const workDir = mkdtempSync(join(tmpdir(), "pocket-onb-walkthrough-"));
  const framesDir = join(workDir, "frames");
  const userDataDir = join(workDir, "chrome");
  mkdirSync(framesDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });

  // 1. Boot REAL SQLite-backed Relay seeded as an upgraded existing user
  const relay = new Relay({ dbPath: join(workDir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
  const relayPort = await relay.listen(0, "127.0.0.1");
  relay.store.putSetting("tutorial", { status: 2, updatedAt: Date.now() - 86_400_000 });
  relay.store.putSetting("assistant.config", { rev: 2, providers: {}, onboardingCompleted: true });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "Desktop Browser", platform: "web" });
  const host = relay.store.createDevice({ kind: "host", name: "MacBook Pro", platform: "darwin" });
  const hostWs = await connectVirtualHost(relayPort, host.token, host.device.id);

  const { server: staticServer, url: appUrl } = await startStaticServer(distDir);
  const debugPort = 19400 + Math.floor(Math.random() * 400);
  const chromePath = findChrome();

  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--mute-audio",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "--force-device-scale-factor=1",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let cdp: CdpClient | null = null;
  let frameIdx = 0;
  const auditResults: Array<{ label: string; viewport: string; clipped: string[]; occluded: string[]; errorToasts: string[] }> = [];

  try {
    const wsUrl = await waitForWsEndpoint(debugPort);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const relayUrl = `http://127.0.0.1:${relayPort}`;

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        if (!window.sessionStorage.getItem("__seeded_once")) {
          window.sessionStorage.setItem("__seeded_once", "1");
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: ${JSON.stringify(relayUrl)},
            lastServer: ${JSON.stringify(relayUrl)},
            token: ${JSON.stringify(viewer.token)},
            deviceId: ${JSON.stringify(viewer.device.id)},
            deviceName: ${JSON.stringify(viewer.device.name)}
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: "light",
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop"
          }));
        }
      `,
    });

    const captureFrame = async (repeat = 1): Promise<Buffer> => {
      const { data } = await cdp!.send("Page.captureScreenshot", { format: "png" });
      const buf = Buffer.from(data, "base64");
      for (let i = 0; i < repeat; i++) {
        frameIdx += 1;
        writeFileSync(join(framesDir, `frame-${String(frameIdx).padStart(4, "0")}.png`), buf);
      }
      return buf;
    };

    const waitForSelector = async (selector: string, timeoutMs = 12_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const ok = await cdp!.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (ok) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for selector: ${selector}`);
    };

    const waitForText = async (needle: string, timeoutMs = 12_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const ok = await cdp!.eval<boolean>(`(document.body?.innerText || "").includes(${JSON.stringify(needle)})`);
        if (ok) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for text: ${needle}`);
    };

    const installOverlayHud = async () => {
      await cdp!.eval(`(() => {
        if (document.getElementById("__ux_walkthrough_hud")) return;
        const hud = document.createElement("div");
        hud.id = "__ux_walkthrough_hud";
        hud.style.cssText = "position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:999999;background:rgba(18,19,24,0.88);color:#fff;padding:6px 14px;border-radius:999px;font:600 12.5px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;pointer-events:none;box-shadow:0 6px 20px rgba(0,0,0,0.22);max-width:78vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
        document.body.appendChild(hud);
        const cursor = document.createElement("div");
        cursor.id = "__ux_walkthrough_cursor";
        cursor.style.cssText = "position:fixed;width:22px;height:22px;border-radius:50%;border:2.5px solid #e11d48;background:rgba(225,29,72,0.18);transform:translate(-50%,-50%);z-index:999998;pointer-events:none;opacity:0;transition:left 160ms ease,top 160ms ease,opacity 160ms ease;";
        document.body.appendChild(cursor);
        window.__setUxCaption = (txt) => { hud.textContent = txt; hud.style.display = txt ? "block" : "none"; };
        window.__moveUxCursor = (x, y, show) => {
          cursor.style.left = x + "px";
          cursor.style.top = y + "px";
          cursor.style.opacity = show ? "1" : "0";
        };
      })()`);
    };

    const setHudVisible = async (visible: boolean, caption = "") => {
      await installOverlayHud();
      await cdp!.eval(`window.__setUxCaption(${JSON.stringify(visible ? caption : "")}); if (!${visible}) window.__moveUxCursor(0, 0, false);`);
    };

    const auditModalGeometry = async (label: string, viewportLabel: string, containerSelector = '[data-testid="assistant-onboarding-modal"]') => {
      const report = await cdp!.eval<{ clipped: string[]; occluded: string[]; errorToasts: string[] }>(`(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const root = document.querySelector(${JSON.stringify(containerSelector)});
        const clipped = [];
        const occluded = [];
        const errorToasts = [];
        for (const t of document.querySelectorAll(".toast-item")) {
          const txt = (t.textContent || "").trim();
          if (t.classList.contains("error") || /404|not found/i.test(txt)) {
            errorToasts.push(txt);
          }
        }
        if (root) {
          const rr = root.getBoundingClientRect();
          if (rr.left < -1 || rr.top < -1 || rr.right > vw + 1 || rr.bottom > vh + 1) {
            clipped.push("modal-root:" + JSON.stringify({ l: rr.left, t: rr.top, r: rr.right, b: rr.bottom, vw, vh }));
          }
          const controls = root.querySelectorAll("button, input, [role='switch'], [role='radio'], [role='option'], [role='tab']");
          for (const el of controls) {
            const st = getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || el.disabled) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            // Skip controls scrolled outside ANY scrollable ancestor box (e.g. .v3-asst-onb-body, .v3-ump-rail, .v3-ump-list)
            const rawCx = r.left + r.width / 2;
            const rawCy = r.top + r.height / 2;
            let scrolledOut = false;
            for (let anc = el.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
              const ast = getComputedStyle(anc);
              if (ast.overflowY === "auto" || ast.overflowY === "scroll" || ast.overflowY === "hidden") {
                const ar = anc.getBoundingClientRect();
                if (rawCy <= ar.top + 1 || rawCy >= ar.bottom - 1) {
                  scrolledOut = true;
                  break;
                }
              }
              if (ast.overflowX === "auto" || ast.overflowX === "scroll" || ast.overflowX === "hidden") {
                const ar = anc.getBoundingClientRect();
                if (rawCx <= ar.left + 1 || rawCx >= ar.right - 1) {
                  scrolledOut = true;
                  break;
                }
              }
            }
            if (scrolledOut) continue;
            const name = el.getAttribute("data-testid") || el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 24) || el.tagName;
            if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
              clipped.push(name);
              continue;
            }
            const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
            const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
              occluded.push(name + " -> hit:" + (hit?.tagName || "null") + "." + (hit?.className || ""));
            }
          }
        }
        return { clipped, occluded, errorToasts };
      })()`);
      auditResults.push({ label, viewport: viewportLabel, ...report });
      if (report.clipped.length || report.occluded.length || report.errorToasts.length) {
        throw new Error(`UI Audit FAILED at "${label}" (${viewportLabel}): ${JSON.stringify(report)}`);
      }
    };

    const saveCleanScreenshot = async (filename: string) => {
      await setHudVisible(false);
      await new Promise((r) => setTimeout(r, 120));
      const { data } = await cdp!.send("Page.captureScreenshot", { format: "png" });
      const path = join(outShots, filename);
      writeFileSync(path, Buffer.from(data, "base64"));
      return path;
    };

    const clickEl = async (selector: string, caption: string, holdFrames = 10) => {
      const rect = await cdp!.eval<{ x: number; y: number; w: number; h: number } | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
      })()`);
      if (!rect || rect.w === 0 || rect.h === 0) {
        throw new Error(`Element not visible for click: ${selector}`);
      }
      await setHudVisible(true, caption);
      await cdp!.eval(`window.__moveUxCursor(${rect.x}, ${rect.y}, true);`);
      await new Promise((r) => setTimeout(r, 160));
      await captureFrame(4);
      await cdp!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
      await cdp!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await cdp!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 70));
        await captureFrame(1);
      }
      await new Promise((r) => setTimeout(r, 180));
      await captureFrame(holdFrames);
    };

    // --- SCENE 1: Load app -> automatic onboarding modal on upgraded existing user ---
    await cdp.send("Page.bringToFront");
    await cdp.send("Page.navigate", { url: appUrl });
    await waitForSelector('[data-testid="assistant-onboarding-modal"]');
    await waitForSelector('[data-testid="onb-step-identity"]');
    await new Promise((r) => setTimeout(r, 400));

    await auditModalGeometry("step1-identity-light", "1440x900");
    await saveCleanScreenshot("onboarding-step1-light.png");

    await setHudVisible(true, "1/6 老用户升级首次打开：服务端下发版本化引导状态，自动弹出步骤 1 认识助理");
    await captureFrame(14);

    // Pick avatar "kuro-cat" & type name "阿柚"
    await clickEl('[data-testid="onb-avatar-kuro-cat"]', "1/6 选择心仪的助理形象，实时预览零闪烁", 10);
    await clickEl('[data-testid="onb-name-input"]', "1/6 为你的私人助理起一个好记的名字「阿柚」", 4);
    await cdp.eval(`(() => {
      const input = document.querySelector('[data-testid="onb-name-input"]');
      if (!input) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "阿柚");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 200));
    await captureFrame(10);

    // --- SCENE 2: Step 2 -> Detected-first local agent + model + effort + API toggle ---
    await clickEl('[data-testid="onb-next-btn"]', "2/6 进入步骤 2：自动探测本机已登录智能体，免填 API 密钥", 8);
    await waitForSelector('[data-testid="onb-step-engine"]');
    await waitForText("已在这台电脑检测到 5 款智能体");
    await new Promise((r) => setTimeout(r, 300));

    await auditModalGeometry("step2-engine-light", "1440x900");
    await saveCleanScreenshot("onboarding-step2-acp-light.png");
    await setHudVisible(true, "2/6 已检测到 5 款本机智能体：点击切换 Codex 并选择 GPT-5.4 与高思考深度");
    await captureFrame(12);

    await clickEl('[data-testid="assistant-driver-acp-codex"]', "2/6 切换到本机 Codex，实时拉取可用模型列表", 10);
    await waitForSelector('[data-testid="ump-model-codex-gpt-5.4"]');
    await clickEl('[data-testid="ump-model-codex-gpt-5.4"]', "2/6 选中具体模型 GPT-5.4（与自定义模型体验完全对等）", 10);
    await clickEl('[data-testid="ump-effort-high"]', "2/6 将思考深度调至「高」", 10);

    // Verify bidirectional toggle to API 模型 and back to 本机智能体
    await clickEl('[data-testid="onb-mode-model"]', "2/6 也可随时切换「API 模型」供电脑关机离线时使用", 10);
    await waitForSelector('[data-testid="onb-api-model-pane"]');
    await auditModalGeometry("step2-api-mode-light", "1440x900");
    await clickEl('[data-testid="onb-mode-acp"]', "2/6 切回「本机智能体」，先前选择完整保留", 8);

    // --- SCENE 3: Step 3 -> Environment check + Upkeep toggles + Atomic apply ---
    await clickEl('[data-testid="onb-next-btn"]', "3/6 进入步骤 3：同步在线电脑与运行中会话状态", 8);
    await waitForSelector('[data-testid="onb-step-ready"]');
    await waitForText("阿柚 已经准备好了");
    await waitForText("已接入 1 台在线电脑，发现 2 个运行中的会话");
    await new Promise((r) => setTimeout(r, 300));

    await auditModalGeometry("step3-ready-light", "1440x900");
    await saveCleanScreenshot("onboarding-step3-ready-light.png");
    await setHudVisible(true, "3/6 助理已就绪：已接入 1 台在线电脑与 2 个运行中会话，开启后台整理偏好");
    await captureFrame(14);

    await clickEl('[data-testid="onb-finish-btn"]', "4/6 点击「开始对话」：原子保存并推进服务端引导完成状态", 12);
    await waitForText("你好，我是阿柚");
    await new Promise((r) => setTimeout(r, 350));

    // Confirm modal is dismissed
    const stillOpenAfterFinish = await cdp.eval<boolean>('Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\'))');
    if (stillOpenAfterFinish) throw new Error("Onboarding modal did not close after finishing");

    await saveCleanScreenshot("onboarding-after-apply-greeting-light.png");
    await setHudVisible(true, "4/6 自动切入助理对话页并展示真实环境开场问候，引导关闭");
    await captureFrame(16);

    // --- SCENE 4: Full browser reload proves server-persisted lifecycle NEVER pops up again ---
    await setHudVisible(true, "5/6 刷新页面：服务端 welcome.lifecycle 已完成，不再重复弹出引导");
    await captureFrame(8);
    await cdp.send("Page.reload", { ignoreCache: true });
    await new Promise((r) => setTimeout(r, 1500));
    await waitForSelector('[data-testid="mode-switch-assistant"]');
    await clickEl('[data-testid="mode-switch-assistant"]', "5/6 刷新后再次进入助理页：确认 0 重复弹窗且问候记录完整保留", 14);
    await waitForText("你好，我是阿柚");
    const poppedAfterReload = await cdp.eval<boolean>('Boolean(document.querySelector(\'[data-testid="assistant-onboarding-modal"]\'))');
    if (poppedAfterReload) throw new Error("Onboarding modal erroneously popped up again after reload!");

    // Verify server GET /v1/lifecycle directly
    const lcCheck = await fetch(`${relayUrl}/v1/lifecycle`, {
      headers: { authorization: `Bearer ${viewer.token}` },
    }).then((r) => r.json()) as any;
    if (lcCheck?.lifecycle?.onboarding?.status !== "completed" || lcCheck?.lifecycle?.onboarding?.completedVersion !== 1) {
      throw new Error(`Unexpected server lifecycle after finish: ${JSON.stringify(lcCheck)}`);
    }

    await saveCleanScreenshot("onboarding-reload-dismissed-light.png");

    // --- SCENE 5: Switch to Dark theme via real Settings UI & verify manual reopen + narrow 900x720 geometry ---
    await clickEl('[data-tour="sidebar-settings"]', "6/6 切换深色模式并验证手动重开与窄屏布局", 6);
    await waitForSelector('[data-tour="settings-frame"]');
    await new Promise((r) => setTimeout(r, 250));
    await cdp.eval(`(() => {
      for (const b of document.querySelectorAll('[data-tour="settings-frame"] button')) {
        const txt = (b.textContent || "").trim();
        if (txt === "深色" || txt === "暗色") {
          b.click();
          break;
        }
      }
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    await clickEl('[data-tour="settings-frame"] .sf-close', "6/6 已切换至深色主题，返回助理主舞台", 6);
    await new Promise((r) => setTimeout(r, 350));
    const confirmedDark = await cdp.eval<string | null>('document.documentElement.getAttribute("data-theme")');
    if (confirmedDark !== "dark") {
      throw new Error(`Expected data-theme="dark" for dark-mode audit, got "${confirmedDark}"`);
    }
    const settingsStillOpen = await cdp.eval<boolean>('Boolean(document.querySelector(\'[data-tour="settings-frame"]\'))');
    if (settingsStillOpen) {
      throw new Error("Settings frame failed to close before dark-mode onboarding audit");
    }

    // Open "更多" menu -> "使用引导" in Dark mode!
    await clickEl('button[aria-label="更多"]', "6/6 深色模式：通过右上角「更多 → 使用引导」随时可重入", 6);
    await waitForSelector('[data-testid="assistant-onboarding-trigger-btn"]');
    await clickEl('[data-testid="assistant-onboarding-trigger-btn"]', "6/6 深色模式：通过右上角「更多 → 使用引导」随时可重入", 10);
    await waitForSelector('[data-testid="onb-step-identity"]');
    // Move mouse to modal center so top-right menu tooltip dismisses cleanly before dark screenshot
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 720, y: 450 });
    await new Promise((r) => setTimeout(r, 300));
    await auditModalGeometry("step1-identity-dark", "1440x900");
    await saveCleanScreenshot("onboarding-step1-dark.png");

    await clickEl('[data-testid="onb-next-btn"]', "6/6 深色模式步骤 2：本机智能体与模型选择器对比度验收", 10);
    await waitForSelector('[data-testid="onb-step-engine"]');
    await new Promise((r) => setTimeout(r, 300));
    await auditModalGeometry("step2-engine-dark", "1440x900");
    await saveCleanScreenshot("onboarding-step2-acp-dark.png");

    // Also audit narrow desktop viewport (900x720) in Dark mode
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 900,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await new Promise((r) => setTimeout(r, 250));
    await auditModalGeometry("step2-engine-dark-narrow", "900x720");

    // Restore 1440x900 for Step 3 dark screenshot & video tail
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await new Promise((r) => setTimeout(r, 200));
    await clickEl('[data-testid="onb-next-btn"]', "6/6 深色模式步骤 3：环境检查与后台整理偏好", 10);
    await waitForSelector('[data-testid="onb-step-ready"]');
    await new Promise((r) => setTimeout(r, 300));
    await auditModalGeometry("step3-ready-dark", "1440x900");
    await saveCleanScreenshot("onboarding-step3-ready-dark.png");

    // Close manual modal cleanly without altering completed server state
    await clickEl('[data-testid="onb-skip-btn"]', "6/6 演示完毕：手动重开随时可关闭返回", 10);

    if (cdp.consoleErrors.length > 0 || cdp.pageExceptions.length > 0) {
      throw new Error(
        `Browser console/page errors detected: consoleErrors=${JSON.stringify(cdp.consoleErrors)} pageExceptions=${JSON.stringify(cdp.pageExceptions)}`,
      );
    }

    // Compile smooth browser-playable H.264 MP4
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate", "10",
        "-i", join(framesDir, "frame-%04d.png"),
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        "-crf", "23",
        "-vf", "scale=1440:900",
        outVideo,
      ],
      { stdio: "pipe" },
    );

    const summary = {
      ok: true,
      frames: frameIdx,
      videoPath: outVideo,
      videoBytes: statSync(outVideo).size,
      screenshotsDir: outShots,
      serverLifecycle: lcCheck.lifecycle,
      consoleErrors: cdp.consoleErrors.length,
      pageExceptions: cdp.pageExceptions.length,
      audits: auditResults,
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (cdp) cdp.close();
    try {
      chrome.kill("SIGKILL");
    } catch {
      /* noop */
    }
    try {
      hostWs.close();
    } catch {
      /* noop */
    }
    staticServer.close();
    await relay.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[record-onboarding-walkthrough] FAIL:", err?.stack || err);
  process.exit(1);
});
