/**
 * Permanent regression suite for T-02 space-close crash, empty-space cross-root isolation,
 * cross-directory same-filename isolation, and all 3 unsaved-draft close race timings
 * (`before` WS push, `after` delayed WS push, and `list`-only `agents.list`).
 *
 * Exercises both deterministic unit contracts AND real Vite + in-process Relay + timed WS host
 * + real Headless Chrome (127.0.0.1 ephemeral ports only, zero external network requests).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROTOCOL_VERSION, type Agent, type Device, type SpaceInfo } from "@herdr-pocket/protocol";
import ts from "typescript";
import { createServer as createViteServer, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return mem.size; },
      clear() { mem.clear(); },
      getItem(k: string) { return mem.has(k) ? mem.get(k)! : null; },
      key(i: number) { return Array.from(mem.keys())[i] ?? null; },
      removeItem(k: string) { mem.delete(k); },
      setItem(k: string, v: string) { mem.set(k, String(v)); },
    } satisfies Storage,
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") {
      return { url: pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { mockApi } = await import("../src/lib/mock.ts");
const { resolveFilesTarget, resolveGitTarget } = await import("../src/shell/ShellWork.tsx");
const {
  DISCONNECTED_SAVE_NO_CANDIDATE_MSG,
  buildLocalCopyFilename,
  findSameHostSameRootWriteCandidates,
  isDisconnectedAgentFileError,
  normalizeCanonicalWorkspaceRoot,
  validateExplicitRebindTarget,
} = await import("../src/views/detachedFileDraftRecovery.ts");
const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 60;
const CHROME_CLOSE_GRACE_MS = 1_500;
const TRANSIENT_CDP_NAV_ERROR_RE = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/i;
const PREF_KEY = "herdr-pocket-client-prefs-v1";
const SESSION_KEY = "herdr-pocket-client-session-v1";

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  for (const root of [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p))) {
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
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr !== "object") return s.close(() => reject(new Error("no port")));
      const { port } = addr;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class HeadlessCdp {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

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
        const d = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(d?.exception?.description || d?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdp> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t02-cdp-"));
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
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error(`Chrome boot timeout:\n${buf}`));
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
        reject(new Error(`Chrome exited (${code}):\n${buf}`));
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
      proc.kill("SIGKILL");
      throw new Error("No DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WS open failed")), { once: true });
    });

    const cdp = new HeadlessCdp(proc, ws, userDataDir);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    return cdp;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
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
      try {
        const ok = await this.evalJson<boolean>(`Boolean(${predicateExpr})`);
        if (ok) return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const targetAlive = this.ws.readyState === WebSocket.OPEN && this.proc.exitCode === null && !this.proc.killed;
        if (!targetAlive || !TRANSIENT_CDP_NAV_ERROR_RE.test(msg)) throw err;
      }
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const snippet = await this.evalJson<string>("(document.body?.innerText || '').slice(0, 360)").catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)}, body=${JSON.stringify(snippet)})`,
    );
  }

  async seedStorageOnNewDocument(entries: Record<string, unknown>): Promise<void> {
    const serialized = Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)] as const);
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        if (sessionStorage.getItem("__hp_t077_seeded__")) return;
        sessionStorage.setItem("__hp_t077_seeded__", "1");
        localStorage.clear();
        for (const [k, v] of ${JSON.stringify(serialized)}) localStorage.setItem(k, v);
      })();`,
    });
  }

  async clickPoint(x: number, y: number, button: "left" | "right" = "left"): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
  }

  async insertText(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  async sleep(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { try { this.proc.kill("SIGKILL"); } catch { /* ignore */ } resolve(); }, CHROME_CLOSE_GRACE_MS);
      this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

async function ensureFilesPanelOpen(cdp: HeadlessCdp): Promise<void> {
  const alreadyOpen = await cdp.evalJson<boolean>("Boolean(document.querySelector('.v3-panel-body.files'))");
  if (alreadyOpen) return;
  const directClicked = await cdp.evalJson<boolean>(`(() => {
    const btn = [...document.querySelectorAll('.v3-panel-btn')].find(
      e => e.getBoundingClientRect().width > 0 && (e.textContent || '').includes('文件')
    );
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
    return true;
  })()`);
  if (!directClicked) {
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"topbar-toolbox-trigger\"]'))");
    await cdp.evalJson("document.querySelector('[data-testid=\"topbar-toolbox-trigger\"]').click()");
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"toolbox-item-files\"]'))");
    await cdp.evalJson("document.querySelector('[data-testid=\"toolbox-item-files\"]').click()");
  }
  await cdp.waitFor("Boolean(document.querySelector('.v3-panel-body.files'))");
}

async function startDesktopVite(): Promise<{ server: ViteDevServer; origin: string; close: () => Promise<void> }> {
  const port = await reservePort();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t02-vite-"));
  const server = await createViteServer({
    root: DESKTOP_ROOT,
    configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
    mode: "web",
    cacheDir,
    server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
    logLevel: "silent",
  });
  await server.listen();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      await server.close();
      try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

type PushOrder = "before" | "after" | "list";

const WS_RFC6455_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload]);
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function attachWsDecoder(socket: net.Socket, onMessage: (text: string) => void): void {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const need = offset + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(offset + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i]! ^ mask[i % 4]!;
        payload = unmasked;
      }
      buf = buf.subarray(need);
      if (opcode === 0x08) { socket.end(); return; }
      if (opcode === 0x09) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
      if (opcode === 0x01) onMessage(payload.toString("utf8"));
    }
  });
}

async function startRelayWithTimedHost(pushOrder: PushOrder, unknownList = false) {
  const at = Date.now();
  const hostId = "host-fixture-1";
  const viewerId = "viewer-fixture-1";
  const viewerToken = "tok-viewer-fixture-1";

  const viewerDevice: Device = {
    id: viewerId,
    name: "测试桌面",
    kind: "viewer",
    platform: "web",
    online: true,
    createdAt: at,
    lastSeenAt: at,
  };
  const devices: Device[] = [
    {
      id: hostId,
      name: "测试主机",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: at,
      lastSeenAt: at,
    },
    viewerDevice,
  ];

  const rpcs: Array<[string, string | null, string]> = [];
  const writes: Array<[string, string, string]> = [];
  const writeAttempts: Array<{ localId: string; cwd: string; expectedMtime?: number; force: boolean }> = [];
  const files = new Map<string, Map<string, { content: string; mtime: number }>>();
  let version = 1;
  let spaces: Array<{ id: string; name: string; folder: string; tabs: unknown[] }> = [];
  let agents: Agent[] = [];
  const extraAgentsByHost = new Map<string, Agent[]>();

  for (const [i, spec] of [
    { title: "backend", hasAgent: true },
    { title: "sandbox", hasAgent: false },
    { title: "studio", hasAgent: true },
  ].entries()) {
    const localId = `fixture${i + 1}`;
    const cwd = `/workspace/${spec.title}`;
    spaces.push({
      id: `room-${i + 1}`,
      name: spec.title,
      folder: cwd,
      tabs: spec.hasAgent
        ? [{ id: `tab-${i}`, name: "", root: { id: `s-${i}`, type: "row", children: [{ id: `p-${i}`, type: "block", size: { weight: 1 }, content: { terminal: localId } }] } }]
        : [],
    });
    if (spec.hasAgent) {
      agents.push({
        deviceId: hostId,
        key: `${hostId}/hc:${localId}`,
        localId,
        source: "hc",
        harness: "codex",
        title: `整理${spec.title}文档`,
        where: `${spec.title} / 笔记`,
        cwd,
        updatedAt: at,
        statusSince: at - 5_000,
        status: "idle",
        isShell: false,
      });
    }
    files.set(
      cwd,
      new Map([
        ["package.json", { content: JSON.stringify({ title: spec.title, edit: "untouched" }, null, 2), mtime: at }],
        ["README.md", { content: `# ${spec.title}\n`, mtime: at }],
      ]),
    );
  }

  const spaceList = () => spaces.map(({ id, name, folder, tabs }, idx) => ({ id, name, folder, terminals: tabs.length, tabs: tabs.length, ...(idx === 0 ? { active: true } : {}) }));
  const sockets = new Set<net.Socket>();
  const viewerSockets = new Set<net.Socket>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  const sendToSocket = (sock: net.Socket, frame: unknown) => {
    if (!sock.destroyed && sock.writable) {
      try { sock.write(encodeWsTextFrame(JSON.stringify(frame))); } catch { /* ignore */ }
    }
  };
  const broadcast = (frame: unknown) => {
    for (const sock of viewerSockets) sendToSocket(sock, frame);
  };
  const publishAgents = () => broadcast({ type: "agents", deviceId: hostId, agents });
  const allSnapshotAgents = () => [...agents, ...[...extraAgentsByHost.values()].flat()];

  const server = http.createServer((req, res) => {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
      "access-control-allow-headers": "authorization,content-type",
      "content-type": "application/json",
    };
    if (req.method === "OPTIONS") { res.writeHead(204, cors).end(); return; }
    const url = req.url ?? "/";
    if (url.startsWith("/v1/devices")) { res.writeHead(200, cors).end(JSON.stringify({ devices })); return; }
    if (url.startsWith("/v1/tutorial")) { res.writeHead(200, cors).end(JSON.stringify({ status: 2 })); return; }
    if (url.startsWith("/v1/lifecycle")) { res.writeHead(200, cors).end(JSON.stringify({ lifecycle: { onboardingCompleted: true, tutorialStatus: 2 } })); return; }
    if (url.startsWith("/v1/assistant/thread")) { res.writeHead(200, cors).end(JSON.stringify({ thread: [], active: null })); return; }
    if (url.startsWith("/v1/assistant/settings")) { res.writeHead(200, cors).end(JSON.stringify({ settings: {} })); return; }
    if (url.startsWith("/v1/tasks")) { res.writeHead(200, cors).end(JSON.stringify({ tasks: [], version: 1 })); return; }
    res.writeHead(200, cors).end(JSON.stringify({ ok: true }));
  });

  server.on("upgrade", (req, socket) => {
    const sock = socket as net.Socket;
    sock.on("error", () => {});
    sockets.add(sock);
    sock.on("close", () => {
      sockets.delete(sock);
      viewerSockets.delete(sock);
    });
    const key = req.headers["sec-websocket-key"];
    if (!key) { sock.destroy(); return; }
    const accept = createHash("sha1").update(`${key}${WS_RFC6455_GUID}`).digest("base64");
    const reqProto = String(req.headers["sec-websocket-protocol"] ?? "");
    const protoLines = reqProto.split(",").map((s) => s.trim()).includes("herdr-pocket-v1")
      ? ["Sec-WebSocket-Protocol: herdr-pocket-v1"]
      : [];
    sock.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        ...protoLines,
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const reqUrl = req.url ?? "";
    const isMainWs = reqUrl.includes("/v1/ws");
    if (isMainWs) viewerSockets.add(sock);

    attachWsDecoder(sock, (text) => {
      let f: { type: string; id?: string; to?: string; method?: string; params?: Record<string, unknown>; stream?: string; ts?: number; t?: number };
      try { f = JSON.parse(text); } catch { return; }

      if (f.type === "ping") { sendToSocket(sock, { type: "pong", ts: f.ts, t: f.t }); return; }
      if (!isMainWs) return;
      if (f.type === "hello") {
        sendToSocket(sock, {
          type: "welcome",
          version: PROTOCOL_VERSION,
          serverVersion: "0.3.46-beta.28",
          device: viewerDevice,
          tutorialStatus: 2,
          lifecycle: { onboardingCompleted: true, tutorialStatus: 2 },
          seq: 1,
        });
        sendToSocket(sock, {
          type: "snapshot",
          seq: 2,
          devices,
          agents: allSnapshotAgents(),
        });
        return;
      }
      if (f.type === "stream_subscribe") {
        sendToSocket(sock, f.stream === "terminal" ? { type: "stream_open", id: f.id, result: { kind: "terminal" } } : { type: "stream_end", id: f.id });
        return;
      }
      if (f.type !== "rpc" || !f.id || !f.method) return;

      const p = f.params ?? {};
      const ag = agents.find((x) => x.key === p.agent || x.localId === p.agent || `hc:${x.localId}` === p.agent);
      const pPath = typeof p.path === "string" ? p.path : "";
      const fullDir = pPath.startsWith("/workspace/") ? pPath.slice(0, pPath.lastIndexOf("/")) : null;
      const cwd = fullDir || (typeof p.cwd === "string" ? p.cwd : "") || ag?.cwd || "";
      const relName = pPath.startsWith("/workspace/") ? pPath.split("/").at(-1) ?? "" : pPath;
      if (f.method.startsWith("files.")) rpcs.push([f.method, cwd || null, relName]);

      try {
        let result: unknown = { ok: true };
        switch (f.method) {
          case "agents.list": result = unknownList ? { ok: true } : { agents }; break;
          case "spaces.list": result = { spaces: spaceList(), canCreate: true, launchers: [{ id: "shell", label: "终端", takesTask: false }], folders: spaces.map((s) => s.folder) }; break;
          case "herdr.doc.get":
          case "herdr.doc.set": result = { value: { spaces }, version }; break;
          case "host.info": result = { platform: "darwin", isDesktop: true, sources: ["hc"], version: "0.3.46-beta.28", status: "online" }; break;
          case "host.quotas": result = { updatedAt: at, bars: [], accounts: [] }; break;
          case "host.accounts.list":
          case "accounts.list": result = { accounts: [] }; break;
          case "agent.runtime": result = {}; break;
          case "terminal.read": result = { text: `Sample workspace — ${cwd || "offline"}`, lines: 1 }; break;
          case "portal.list": result = { items: [] }; break;
          case "host.metrics": result = { updatedAt: at }; break;
          case "files.list": {
            const dir = files.get(cwd);
            if (!dir) throw new Error("no fixture directory");
            result = { root: cwd, path: "", entries: [...dir].map(([name, file]) => ({ name, path: name, kind: "file", size: Buffer.byteLength(file.content), mtime: file.mtime })), truncated: false };
            break;
          }
          case "files.read": {
            if (!ag) {
              const e = new Error("找不到这个 agent，可能已经关掉了") as Error & { code?: string };
              e.code = "not_found";
              throw e;
            }
            const item = files.get(ag.cwd ?? cwd)?.get(relName);
            if (!item) {
              const e = new Error("no fixture file") as Error & { code?: string };
              e.code = "not_found";
              throw e;
            }
            const size = Buffer.byteLength(item.content);
            result = { path: relName, size, mtime: item.mtime, binary: false, kind: "text", truncated: false, offset: 0, bytes: size, text: item.content, encoding: "utf8", bom: false, language: relName.endsWith("json") ? "json" : "markdown" };
            break;
          }
          case "files.write": {
            if (!ag) {
              const e = new Error("找不到这个 agent，可能已经关掉了") as Error & { code?: string };
              e.code = "not_found";
              throw e;
            }
            const item = files.get(ag.cwd ?? cwd)?.get(relName);
            if (!item) {
              const e = new Error("no fixture file") as Error & { code?: string };
              e.code = "not_found";
              throw e;
            }
            const expectedMtime = typeof p.expectedMtime === "number" ? p.expectedMtime : undefined;
            const isForce = Boolean(p.force);
            writeAttempts.push({ localId: ag.localId, cwd: ag.cwd ?? cwd, expectedMtime, force: isForce });
            if (expectedMtime !== undefined && !isForce && Math.round(item.mtime) !== Math.round(expectedMtime)) {
              const e = new Error("文件已被外部修改，请先重新加载或选择覆盖保存") as Error & { code?: string };
              e.code = "conflict";
              throw e;
            }
            const content = String(p.content ?? "");
            item.content = content;
            item.mtime += 1;
            writes.push([ag.cwd ?? cwd, relName, content]);
            result = { path: relName, size: Buffer.byteLength(content), mtime: item.mtime, encoding: "utf8", bom: false };
            break;
          }
          case "space.delete": {
            const hit = spaces.find((s) => (p.spaceId ? s.id === p.spaceId : s.name === p.spaceName));
            if (!hit) throw new Error("missing space");
            const prev = agents.length;
            spaces = spaces.filter((s) => s !== hit);
            agents = agents.filter((a) => (a.where?.split(" / ")[0] ?? "") !== hit.name);
            version += 1;
            if (pushOrder === "before") publishAgents();
            if (pushOrder === "after") {
              const timer = setTimeout(() => { pendingTimers.delete(timer); publishAgents(); }, 420);
              pendingTimers.add(timer);
            }
            result = { ok: true, closedTerminals: prev - agents.length };
            break;
          }
          case "git.status": result = { root: cwd, branch: "main", staged: [], unstaged: [], entries: [], files: [], ahead: 0, behind: 0 }; break;
          case "session.fetch": result = { events: [], more: false }; break;
          case "session.children": result = { sessions: [] }; break;
        }
        sendToSocket(sock, { type: "rpc_result", id: f.id, result });
      } catch (err) {
        const e = err as Error & { code?: string };
        sendToSocket(sock, { type: "rpc_result", id: f.id, error: { code: e.code || "unsupported", message: e.message } });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  const relayUrl = `http://127.0.0.1:${addr.port}`;

  return {
    relayUrl,
    hostId,
    viewerId,
    viewerToken,
    rpcs,
    writes,
    writeAttempts,
    mutateFile(cwd: string, name: string, content: string) {
      const item = files.get(cwd)?.get(name);
      if (!item) throw new Error(`missing fixture file ${cwd}/${name}`);
      item.content = content;
      item.mtime += 1;
    },
    moveOrRemoveAgent(localId: string, nextCwd: string | null) {
      agents = agents.filter((a) => a.localId !== localId);
      if (nextCwd) {
        agents.push({
          deviceId: hostId, key: `${hostId}/hc:${localId}`, localId, source: "hc", harness: "codex",
          title: `移动后${localId}`, where: `移动 / ${localId}`, cwd: nextCwd,
          updatedAt: Date.now(), statusSince: Date.now() - 1_000, status: "idle", isShell: false,
        });
      }
      publishAgents();
    },
    spawnLiveAgent(spec: { localId: string; cwd: string; title: string; where?: string }) {
      const next: Agent = {
        deviceId: hostId,
        key: `${hostId}/hc:${spec.localId}`,
        localId: spec.localId,
        source: "hc",
        harness: "codex",
        title: spec.title,
        where: spec.where ?? `${spec.title} / 恢复`,
        cwd: spec.cwd,
        updatedAt: Date.now(),
        statusSince: Date.now() - 1_000,
        status: "idle",
        isShell: false,
      };
      agents = [...agents, next];
      publishAgents();
      return next;
    },
    async spawnOtherHostWithCwd(cwd: string) {
      const otherHostId = `host-other-${extraAgentsByHost.size + 1}`;
      const otherDevice: Device = {
        id: otherHostId,
        name: "异机主机",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      const otherAgent: Agent = {
        deviceId: otherHostId,
        key: `${otherHostId}/hc:other1`,
        localId: "other1",
        source: "hc",
        harness: "codex",
        title: "异机同名目录连接",
        where: "backend / 异机",
        cwd,
        updatedAt: Date.now(),
        statusSince: Date.now() - 1_000,
        status: "idle",
        isShell: false,
      };
      devices.push(otherDevice);
      extraAgentsByHost.set(otherHostId, [otherAgent]);
      broadcast({ type: "device", device: otherDevice });
      broadcast({ type: "agents", deviceId: otherHostId, agents: [otherAgent] });
      return otherHostId;
    },
    close: async () => {
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("T-02 space close crash, empty-space isolation, and unsaved draft retention", () => {
  test("unit contract: mock agents.list returns valid Agent[] and empty spaces never borrow another space's workspace", async () => {
    const res = (await mockApi.call("dev-mac", "agents.list", { includeShells: true })) as { agents?: Agent[] };
    assert.ok(Array.isArray(res?.agents), "mock agents.list must return an Agent[] array");
    assert.ok(res.agents.length > 0 && res.agents.every((a) => typeof a.key === "string" && a.deviceId === "dev-mac"));

    const host = "dev-mac";
    const backendAgent: Agent = {
      deviceId: host, key: `${host}/hc:1`, localId: "1", source: "hc", harness: "claude",
      title: "backend", where: "backend / main", cwd: "/workspace/backend", status: "idle", updatedAt: Date.now(), isShell: false,
    };
    const studioAgent: Agent = {
      deviceId: host, key: `${host}/hc:2`, localId: "2", source: "hc", harness: "codex",
      title: "studio", where: "studio / main", cwd: "/workspace/studio", status: "idle", updatedAt: Date.now(), isShell: false,
    };
    const spacesMap: Record<string, SpaceInfo[]> = {
      [host]: [
        { id: "sp-1", name: "backend", folder: "/workspace/backend", terminals: 1 },
        { id: "sp-2", name: "sandbox", folder: "/workspace/sandbox", terminals: 0 },
        { id: "sp-3", name: "unbound-empty", terminals: 0 },
        { id: "sp-4", name: "studio", folder: "/workspace/studio", terminals: 1 },
      ],
    };
    const devices = { [host]: { online: true } };

    // Empty space with folder: stays scoped to sandbox, NEVER leaks backend!
    const sandboxFiles = resolveFilesTarget({
      allAgents: [backendAgent, studioAgent],
      devices,
      spacesMap,
      selectedSpace: `${host}\u0000sandbox`,
      tabAgentKey: null,
      lastAgentKey: backendAgent.key,
    });
    assert.equal(sandboxFiles.agent, undefined);
    assert.equal(sandboxFiles.fromSelectedSpace, true);
    assert.equal(sandboxFiles.spaceName, "sandbox");
    assert.equal(sandboxFiles.spaceFolder, "/workspace/sandbox");

    // Empty unbound space: neither Files nor Git leaks another space!
    const unboundFiles = resolveFilesTarget({
      allAgents: [backendAgent, studioAgent],
      devices,
      spacesMap,
      selectedSpace: `${host}\u0000unbound-empty`,
      tabAgentKey: null,
      lastAgentKey: backendAgent.key,
    });
    assert.equal(unboundFiles.agent, undefined);
    assert.equal(unboundFiles.fromSelectedSpace, true);
    const unboundGit = resolveGitTarget({
      filesTarget: unboundFiles,
      focusedContent: null,
      selectedSpace: `${host}\u0000unbound-empty`,
      spacesMap,
      devices,
    });
    assert.equal(unboundGit.cwd, undefined);
    assert.equal(unboundGit.agent, undefined);

    // Cross-directory same-filename isolation: backend vs studio pin their own agents & cwds
    const backendFiles = resolveFilesTarget({
      allAgents: [backendAgent, studioAgent], devices, spacesMap,
      selectedSpace: `${host}\u0000backend`, tabAgentKey: null,
    });
    const studioFiles = resolveFilesTarget({
      allAgents: [backendAgent, studioAgent], devices, spacesMap,
      selectedSpace: `${host}\u0000studio`, tabAgentKey: null,
    });
    assert.equal(backendFiles.agent?.cwd, "/workspace/backend");
    assert.equal(studioFiles.agent?.cwd, "/workspace/studio");

    // Detached draft recovery contracts: canonical root matching, honest disconnected error classification, strict same-host same-root gating
    assert.equal(normalizeCanonicalWorkspaceRoot("/workspace/backend/"), "/workspace/backend");
    assert.equal(normalizeCanonicalWorkspaceRoot("C:\\Work\\Demo\\"), "c:/Work/Demo");
    assert.equal(normalizeCanonicalWorkspaceRoot("../escape"), "");
    assert.equal(normalizeCanonicalWorkspaceRoot("relative/path"), "");
    assert.equal(buildLocalCopyFilename("package.json", "sub/package.json"), "package.json");
    assert.equal(buildLocalCopyFilename("", "/workspace/backend/README.md"), "README.md");

    // Honest error classifier: closed agent `not_found` -> disconnected; real disk missing -> NOT disconnected; `forbidden` (readOnly) -> NEVER masked
    assert.equal(isDisconnectedAgentFileError({ code: "not_found", message: "找不到这个 agent，可能已经关掉了" }), true);
    assert.equal(isDisconnectedAgentFileError({ code: "not_found", message: "ENOENT" }, { agentDisconnected: true }), true);
    assert.equal(isDisconnectedAgentFileError({ code: "not_found", message: "ENOENT: no such file" }, { agentDisconnected: false }), false);
    assert.equal(isDisconnectedAgentFileError({ code: "forbidden", message: "这台电脑开了只读模式" }, { agentDisconnected: true }), false);
    assert.match(DISCONNECTED_SAVE_NO_CANDIDATE_MSG, /原空间连接已关闭，内容尚未写入磁盘/);

    const otherHost = "dev-other";
    const sameRootLive: Agent = { ...backendAgent, key: `${host}/hc:reborn`, localId: "reborn", title: "重连后端", updatedAt: Date.now() + 100 };
    const subDirLive: Agent = { ...backendAgent, key: `${host}/hc:sub`, localId: "sub", cwd: "/workspace/backend/sub" };
    const dormantSameRoot: Agent = { ...backendAgent, key: `${host}/hc:dormant`, localId: "dormant", dormant: true };
    const unifloSameRoot: Agent = { ...backendAgent, key: `${host}/uniflo:hist`, localId: "hist", source: "uniflo" };
    const otherHostSameRoot: Agent = { ...backendAgent, deviceId: otherHost, key: `${otherHost}/hc:1`, localId: "1" };

    const candidates = findSameHostSameRootWriteCandidates({
      sourceDeviceId: host,
      sourceAgentKey: backendAgent.key,
      sourceCwd: "/workspace/backend/",
      agentsByHost: {
        [host]: [backendAgent, studioAgent, subDirLive, dormantSameRoot, unifloSameRoot, sameRootLive],
        [otherHost]: [otherHostSameRoot],
      },
      devices: { [host]: { online: true }, [otherHost]: { online: true } },
    });
    assert.deepEqual(candidates.map((a) => a.key), [sameRootLive.key], "ONLY live confirmed same-host exact-same-root agent may be offered");
    assert.equal(
      validateExplicitRebindTarget(otherHostSameRoot.key, {
        sourceDeviceId: host, sourceAgentKey: backendAgent.key, sourceCwd: "/workspace/backend",
        agentsByHost: { [host]: [sameRootLive], [otherHost]: [otherHostSameRoot] },
        devices: { [host]: { online: true }, [otherHost]: { online: true } },
      }),
      null,
      "Cross-host candidate must be rejected at confirm time",
    );
    assert.equal(
      validateExplicitRebindTarget(studioAgent.key, {
        sourceDeviceId: host, sourceAgentKey: backendAgent.key, sourceCwd: "/workspace/backend",
        agentsByHost: { [host]: [studioAgent, sameRootLive] },
        devices: { [host]: { online: true } },
      }),
      null,
      "Different-directory candidate must be rejected at confirm time",
    );
    assert.deepEqual(
      findSameHostSameRootWriteCandidates({
        sourceDeviceId: host, sourceAgentKey: backendAgent.key, sourceCwd: "/workspace/backend",
        agentsByHost: { [host]: [sameRootLive] }, devices: { [host]: { online: true } }, hostReadOnly: true,
      }),
      [],
      "Read-only host must NEVER offer write rebind candidates",
    );
  });

  test("real Headless Chrome: Demo mode empty sandbox has 0 cross-space leak & closing sandbox/backend has 0 crash + keeps unsaved draft", async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required for real-browser acceptance");

    const vite = await startDesktopVite();
    const { origin } = vite;
    const cdp = await HeadlessCdp.launch(chromeBin);
    try {
      await cdp.setViewport(1280, 720);
      // Seed prefs/session BEFORE first document script runs so Page 1's unload flush can never overwrite tutorialStatus back to 0.
      await cdp.seedStorageOnNewDocument({
        [PREF_KEY]: { theme: "dark", tutorialStatus: 2, onboarding: "done", deviceName: "Demo Browser" },
        [SESSION_KEY]: { server: "demo://local", token: "demo-token", deviceId: "dev-viewer", deviceName: "Demo Browser" },
      });
      await cdp.goto(origin);
      await cdp.waitFor("document.querySelectorAll('.v3-row.v3-space').length >= 3 && document.querySelectorAll('.v3-row.v3-space.selected').length > 0");
      await cdp.sleep(300);

      // 1. Click empty `sandbox` space -> open Files panel -> MUST NOT show backend / ~/work/demo-app / package.json!
      const sandboxPt = await cdp.evalJson<{ x: number; y: number; hitInside: boolean; hitClass: string }>(`(() => {
        const el = [...document.querySelectorAll('.v3-row.v3-space')].find(e => (e.textContent || '').includes('sandbox'));
        el.scrollIntoView({ block: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, hitInside: Boolean(hit && el.contains(hit)), hitClass: String(hit?.className || '') };
      })()`);
      assert.equal(sandboxPt.hitInside, true, `sandbox row must be unobstructed at click point (hit=${sandboxPt.hitClass})`);
      await cdp.clickPoint(sandboxPt.x, sandboxPt.y, "left");
      await cdp.waitFor("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('sandbox') && e.getAttribute('aria-pressed') === 'true')");
      await cdp.sleep(200);

      // Open Files drawer
      await ensureFilesPanelOpen(cdp);
      await cdp.sleep(300);

      const sandboxPanelText = await cdp.evalJson<string>("document.querySelector('.v3-panel')?.textContent || ''");
      assert.match(sandboxPanelText, /sandbox/, "Files panel must show sandbox");
      assert.match(sandboxPanelText, /~\/scratch/, "Files panel must reference sandbox's own folder");
      assert.equal(sandboxPanelText.includes("demo-app"), false, "Empty sandbox MUST NOT leak backend ~/work/demo-app");
      assert.equal(sandboxPanelText.includes("package.json"), false, "Empty sandbox MUST NOT leak backend files");

      // 2. Right-click `sandbox` -> cancel -> close -> 0 crash, 0 console/page errors, sandbox removed
      await cdp.clickPoint(sandboxPt.x, sandboxPt.y, "right");
      await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间…')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间…').click()");
      await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '取消').click()");
      await cdp.sleep(200);
      assert.equal(await cdp.evalJson<boolean>("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('sandbox'))"), true);

      await cdp.clickPoint(sandboxPt.x, sandboxPt.y, "right");
      await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间…')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间…').click()");
      await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间').click()");
      await cdp.sleep(600);

      assert.equal(await cdp.evalJson<boolean>("document.body.textContent.includes('界面渲染出错')"), false, "Closing sandbox must NOT crash page");
      assert.equal(await cdp.evalJson<boolean>("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('sandbox'))"), false, "sandbox must be removed after close");

      // 3. Click active `backend` -> open `package.json` -> edit unsaved `PendingMarkerOne` -> close `backend` -> 0 crash + draft intact!
      const backendPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
        const el = [...document.querySelectorAll('.v3-row.v3-space')].find(e => (e.textContent || '').includes('backend'));
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await cdp.clickPoint(backendPt.x, backendPt.y, "left");
      await cdp.sleep(250);
      await ensureFilesPanelOpen(cdp);
      await cdp.waitFor("[...document.querySelectorAll('.tree-row')].some(r => (r.textContent || '').includes('package.json'))");
      await cdp.evalJson("[...document.querySelectorAll('.tree-row')].find(r => (r.textContent || '').includes('package.json')).click()");
      await cdp.waitFor("Boolean(document.querySelector('.monaco-editor .view-lines'))");
      await cdp.sleep(300);
      // Enter edit mode if the file viewer opened read-only
      await cdp.evalJson(`(() => {
        const b = [...document.querySelectorAll('.file-head-btn, button')].find(x => (x.textContent || '').trim() === '编辑' && x.getBoundingClientRect().width > 0);
        if (b) b.click();
        return Boolean(b);
      })()`);
      await cdp.sleep(250);

      // Focus Monaco editor and insert unsaved marker
      const editorPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('.monaco-editor .view-lines').getBoundingClientRect();
        return { x: r.left + 20, y: r.top + 12 };
      })()`);
      await cdp.clickPoint(editorPt.x, editorPt.y, "left");
      await cdp.insertText("PendingMarkerOne");
      await cdp.sleep(300);
      assert.equal(await cdp.evalJson<boolean>("(document.querySelector('.monaco-editor')?.textContent || '').includes('PendingMarkerOne')"), true);

      // Close `backend` -> verify dirty warning -> confirm close -> 0 crash + draft reachable!
      await cdp.clickPoint(backendPt.x, backendPt.y, "right");
      await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间…')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间…').click()");
      await cdp.waitFor("document.body.textContent.includes('未保存的文件编辑会原样保留')");
      await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间').click()");
      await cdp.sleep(700);

      assert.equal(await cdp.evalJson<boolean>("document.body.textContent.includes('界面渲染出错')"), false, "Closing backend must NOT crash page");
      assert.equal(await cdp.evalJson<boolean>("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('backend'))"), false);
      assert.match(await cdp.evalJson<string>("document.body.textContent || ''"), /已保留 1 个未保存文件/, "Demo mode close must report 1 preserved unsaved file");
      // WITHOUT clicking any top tab, the preserved dirty package.json editor & recovery bar MUST remain focused immediately (NEVER "没有打开的标签")!
      assert.equal(
        await cdp.evalJson<boolean>("(document.body.innerText || '').includes('没有打开的标签')"),
        false,
        "Demo mode close with dirty file must NOT fall into empty '没有打开的标签' view",
      );
      await cdp.waitFor("Boolean(document.querySelector('.v3-tab.active [data-testid=\"tab-dirty-dot\"]'))");
      await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-disconnected-recovery-bar\"]'))");
      assert.deepEqual(cdp.pageErrors, [], `Zero uncaught page errors expected: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `Zero console errors expected: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      await cdp.close();
      await vite.close();
    }
  });

  test("real Relay + timed host + real Headless Chrome: empty sandbox 0 cross-root, cross-dir same-name isolation, and all 3 close race timings (before/after/list) preserve unsaved draft", async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required for real-browser acceptance");

    const vite = await startDesktopVite();
    const { origin } = vite;
    try {
      const variants: Array<{ label: string; pushOrder: PushOrder; unknownList: boolean }> = [
        { label: "before", pushOrder: "before", unknownList: false },
        { label: "after", pushOrder: "after", unknownList: false },
        { label: "list", pushOrder: "list", unknownList: false },
        { label: "list-malformed", pushOrder: "list", unknownList: true },
      ];
      for (const { label, pushOrder, unknownList } of variants) {
        const sim = await startRelayWithTimedHost(pushOrder, unknownList);
        const cdp = await HeadlessCdp.launch(chromeBin);
        try {
          await cdp.setViewport(1440, 900);
          await cdp.seedStorageOnNewDocument({
            [PREF_KEY]: { theme: "light", tutorialStatus: 2, onboarding: "done", deviceName: "Test Viewer" },
            [SESSION_KEY]: { server: sim.relayUrl, token: sim.viewerToken, deviceId: sim.viewerId, deviceName: "Test Viewer" },
          });
          await cdp.goto(origin);
          await cdp.waitFor("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('backend')) && document.querySelectorAll('.v3-row.v3-space.selected').length > 0");
          await cdp.sleep(300);
          // Dismiss any first-run tour overlay if the fresh :memory: relay pushed tutorialStatus=0
          await cdp.evalJson(`(() => {
            for (const label of ['跳过', '跳过引导', '稍后再说']) {
              const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === label && b.getBoundingClientRect().width > 0);
              if (btn) btn.click();
            }
          })()`);
          await cdp.sleep(150);

          // On the first pass (`before`), also verify empty `sandbox` triggers 0 cross-root RPCs & cross-dir `studio/package.json` isolation!
          if (label === "before") {
            const sandboxPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
              const el = [...document.querySelectorAll('.v3-row.v3-space')].find(e => (e.textContent || '').includes('sandbox'));
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
            await cdp.clickPoint(sandboxPt.x, sandboxPt.y, "left");
            await cdp.waitFor("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('sandbox') && e.getAttribute('aria-pressed') === 'true')");
            await cdp.sleep(200);
            await ensureFilesPanelOpen(cdp);
            await cdp.sleep(350);
            assert.equal(sim.rpcs.filter(([m]) => m.startsWith("files.")).length, 0, "Empty sandbox must trigger 0 cross-root files.* RPCs");
            assert.equal(await cdp.evalJson<boolean>("(document.querySelector('.v3-panel')?.textContent || '').includes('/workspace/backend')"), false);

            // Cross-directory same-filename isolation: open studio/package.json -> verify content is studio, not backend
            const studioPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
              const el = [...document.querySelectorAll('.v3-row.v3-space')].find(e => (e.textContent || '').includes('studio'));
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
            await cdp.clickPoint(studioPt.x, studioPt.y, "left");
            await cdp.waitFor("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('studio') && e.getAttribute('aria-pressed') === 'true')");
            await cdp.sleep(200);
            await ensureFilesPanelOpen(cdp);
            await cdp.waitFor("[...document.querySelectorAll('.tree-row')].some(r => (r.textContent || '').includes('package.json'))");
            await cdp.evalJson("[...document.querySelectorAll('.tree-row')].find(r => (r.textContent || '').includes('package.json')).click()");
            await cdp.waitFor("[...document.querySelectorAll('.monaco-editor')].some(e => e.getBoundingClientRect().width > 0 && (e.textContent || '').includes('studio'))");
            assert.ok(sim.rpcs.some(([m, cwd, k]) => m === "files.read" && cwd === "/workspace/studio" && k === "package.json"));
          }

          // Select `backend` -> open Files -> on `before` also open clean `README.md` -> open `package.json` -> edit unsaved `PendingMarkerOne`
          const backendPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
            const el = [...document.querySelectorAll('.v3-row.v3-space')].find(e => (e.textContent || '').includes('backend'));
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`);
          await cdp.clickPoint(backendPt.x, backendPt.y, "left");
          await cdp.waitFor("[...document.querySelectorAll('.v3-row.v3-space')].some(e => (e.textContent || '').includes('backend') && e.getAttribute('aria-pressed') === 'true')");
          await cdp.sleep(200);
          await ensureFilesPanelOpen(cdp);
          await cdp.waitFor("[...document.querySelectorAll('.tree-row')].some(r => (r.textContent || '').includes('package.json'))");
          if (label === "before") {
            await cdp.evalJson("[...document.querySelectorAll('.tree-row')].find(r => (r.textContent || '').includes('README.md')).click()");
            await cdp.waitFor("[...document.querySelectorAll('.v3-tab')].some(t => (t.textContent || '').includes('README.md'))");
          }
          await cdp.evalJson("[...document.querySelectorAll('.tree-row')].find(r => (r.textContent || '').includes('package.json')).click()");
          await cdp.waitFor("[...document.querySelectorAll('.monaco-editor')].some(e => e.getBoundingClientRect().width > 0 && (e.textContent || '').includes('backend'))");
          await cdp.sleep(250);
          // Enter edit mode if the file viewer opened read-only
          await cdp.evalJson(`(() => {
            const b = [...document.querySelectorAll('.file-head-btn, button')].find(x => (x.textContent || '').trim() === '编辑' && x.getBoundingClientRect().width > 0);
            if (b) b.click();
            return Boolean(b);
          })()`);
          await cdp.sleep(250);

          const edPt = await cdp.evalJson<{ x: number; y: number }>(`(() => {
            const editor = [...document.querySelectorAll('.monaco-editor')].find(
              el => el.getBoundingClientRect().width > 0 && (el.textContent || '').includes('backend')
            ) || [...document.querySelectorAll('.monaco-editor')].filter(el => el.getBoundingClientRect().width > 0).at(-1);
            const r = editor.querySelector('.view-lines').getBoundingClientRect();
            return { x: r.left + 20, y: r.top + 12 };
          })()`);
          await cdp.clickPoint(edPt.x, edPt.y, "left");
          await cdp.waitFor("Boolean(document.activeElement?.closest('.monaco-editor'))");
          await cdp.insertText("PendingMarkerOne");
          await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");

          // Close `backend` under timing = label (`before` / `after` / `list` / `list-malformed`)
          await cdp.clickPoint(backendPt.x, backendPt.y, "right");
          await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间…')");
          await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间…').click()");
          await cdp.waitFor("document.body.textContent.includes('未保存的文件编辑会原样保留')");
          // Cancel first -> draft remains
          await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '取消').click()");
          await cdp.sleep(200);
          assert.equal(await cdp.evalJson<boolean>("[...document.querySelectorAll('.monaco-editor')].some(e => e.getBoundingClientRect().width > 0 && (e.textContent || '').includes('PendingMarkerOne'))"), true);

          // Confirm close -> wait >420ms so `after` delayed WS push + `agents.list` both settle!
          await cdp.clickPoint(backendPt.x, backendPt.y, "right");
          await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间…')");
          await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间…').click()");
          await cdp.waitFor("[...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '关闭空间')");
          await cdp.evalJson("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '关闭空间').click()");
          await cdp.sleep(900);

          assert.equal(await cdp.evalJson<boolean>("document.body.textContent.includes('界面渲染出错')"), false, `[${label}] must not crash`);
          assert.equal(sim.writes.length, 0, `[${label}] closing space must NOT auto-write disk`);
          const toastText = await cdp.evalJson<string>("document.body.textContent || ''");
          assert.match(toastText, /已保留 1 个未保存文件/, `[${label}] toast must report 1 preserved unsaved file`);
          if (label === "before") {
            assert.equal(
              await cdp.evalJson<boolean>("[...document.querySelectorAll('.v3-tab')].some(t => (t.textContent || '').includes('README.md'))"),
              false,
              "[before] clean README.md tab must close cleanly while dirty package.json is kept",
            );
          }
          if (label === "list-malformed") {
            assert.equal(
              await cdp.evalJson<boolean>("(document.body.textContent || '').includes('整理studio文档')"),
              true,
              "[list-malformed] malformed agents.list ({ ok: true }) must not wipe remaining studio agent",
            );
          }

          // WITHOUT clicking any top tab, preserved dirty `package.json` MUST remain immediately active & visible in center stage (NEVER '没有打开的标签')!
          assert.equal(
            await cdp.evalJson<boolean>("(document.body.innerText || '').includes('没有打开的标签')"),
            false,
            `[${label}] closing space with dirty file must NOT show '没有打开的标签'`,
          );
          await cdp.waitFor("Boolean(document.querySelector('.v3-tab.active [data-testid=\"tab-dirty-dot\"]'))");
          await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");
          await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-disconnected-recovery-bar\"]'))");
          // Also verify manual tab switching is completely un-hijacked: user can switch to studio tab and back to dirty package.json freely!
          if (label === "before") {
            const switchedToStudio = await cdp.evalJson<boolean>(`(() => {
              const tab = [...document.querySelectorAll('.v3-tab')].find(t => (t.textContent || '').includes('整理studio文档'));
              if (!tab) return false;
              tab.click();
              return true;
            })()`);
            assert.equal(switchedToStudio, true, "[before] user must be able to click studio tab freely");
            await cdp.waitFor("(document.querySelector('.v3-tab.active')?.textContent || '').includes('整理studio文档')");
            await cdp.waitFor("(document.body.innerText || '').includes('Sample workspace — /workspace/studio')");
            await cdp.evalJson(`(() => {
              const tab = [...document.querySelectorAll('.v3-tab')].find(t => (t.textContent || '').includes('package.json') && t.querySelector('[data-testid="tab-dirty-dot"]'));
              if (tab) tab.click();
            })()`);
            await cdp.waitFor("Boolean(document.querySelector('.v3-tab.active [data-testid=\"tab-dirty-dot\"]'))");
            await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");
          }

          // Late Save with NO same-host same-root connection: MUST show honest disconnected error (NEVER '可能已被删除或改名'), 0 writes, draft intact!
          const clickedSave = await cdp.evalJson<boolean>(`(() => {
            const btn = document.querySelector('[data-testid="file-save-btn"]') || [...document.querySelectorAll('.file-head-btn.primary')].find(b => (b.textContent || '').includes('保存') && !b.disabled);
            if (!btn || btn.disabled) return false;
            btn.click();
            return true;
          })()`);
          assert.equal(clickedSave, true, `[${label}] Save button should be clickable to trigger honest disconnected guidance`);
          await cdp.sleep(350);
          const afterLateSaveText = await cdp.evalJson<string>("document.body.textContent || ''");
          assert.match(afterLateSaveText, /原空间连接已关闭，内容尚未写入磁盘/, `[${label}] must honestly state source connection closed and not written to disk`);
          assert.equal(afterLateSaveText.includes("可能已被删除或改名"), false, `[${label}] MUST NEVER misreport closed agent as deleted/renamed file`);
          assert.equal(sim.writes.length, 0, `[${label}] late save with no same-root connection must perform 0 writes`);
          assert.equal(
            await cdp.evalJson<boolean>("[...document.querySelectorAll('.monaco-editor')].some(e => e.getBoundingClientRect().width > 0 && (e.textContent || '').includes('PendingMarkerOne'))"),
            true,
            `[${label}] unsaved marker must remain visible after disconnected save attempt`,
          );

          // On `before` pass, exercise full rescue workflow in real Chrome:
          // (a) Export local copy downloads a Blob containing PendingMarkerOne;
          // (b) Cross-host same-cwd AND same-host different-cwd agents MUST NOT unlock rebind;
          // (c) Same-host exact-same-cwd live agent unlocks explicit modal confirmation -> writes ONLY to `/workspace/backend/package.json`!
          if (label === "before") {
            const exported = await cdp.evalJson<{ filename: string; text: string }>(`(async () => {
              let captured = null;
              const origClick = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function() {
                if (this.download && this.href && this.href.startsWith('blob:')) {
                  captured = { download: this.download, href: this.href };
                  return;
                }
                return origClick.call(this);
              };
              try {
                const btn = document.querySelector('[data-testid="file-recovery-export-btn"]') || document.querySelector('[data-testid="viewer-editor-export-copy"]');
                btn.click();
              } finally {
                HTMLAnchorElement.prototype.click = origClick;
              }
              if (!captured) return { filename: '', text: '' };
              const text = await (await fetch(captured.href)).text();
              return { filename: captured.download, text };
            })()`);
            assert.equal(exported.filename, "package.json", "[before] local copy export must use package.json filename");
            assert.match(exported.text, /PendingMarkerOne/, "[before] exported local Blob copy must contain unsaved PendingMarkerOne draft");

            // Cross-host `/workspace/backend` + same-host `/workspace/backend/sub` MUST NOT enable rebind button!
            await sim.spawnOtherHostWithCwd("/workspace/backend");
            sim.spawnLiveAgent({ localId: "sub1", cwd: "/workspace/backend/sub", title: "子目录连接", where: "sub / 节点" });
            await cdp.sleep(400);
            assert.equal(
              await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]'))"),
              false,
              "[before] cross-host same-cwd and same-host subdir agents MUST NOT be offered as rebind targets",
            );

            // Same-host exact `/workspace/backend` live agent -> unlocks explicit confirmation button (0 auto-writes before user confirms!)
            sim.spawnLiveAgent({ localId: "reborn1", cwd: "/workspace/backend", title: "同目录恢复连接", where: "backend / 恢复" });
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]'))");
            assert.equal(sim.writes.length, 0, "[before] spawning same-root live agent must NEVER auto-write without user confirmation");

            // Open explicit rebind modal -> verify host & canonical root are shown -> confirm save!
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-modal\"]'))");
            const modalText = await cdp.evalJson<string>("document.querySelector('[data-testid=\"file-rebind-modal\"]')?.textContent || ''");
            assert.match(modalText, /\/workspace\/backend/, "[before] rebind modal must display exact target root /workspace/backend");
            assert.match(modalText, /reborn1/, "[before] rebind modal must display exact target connection");
            assert.equal(sim.writes.length, 0, "[before] opening rebind modal must still have 0 writes before clicking confirm");

            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]').click()");
            await cdp.waitFor("!document.querySelector('[data-testid=\"file-rebind-modal\"]')");
            await cdp.sleep(350);
            assert.equal(sim.writes.length, 1, "[before] confirmed same-root rebind save must perform exactly 1 write");
            assert.equal(sim.writes[0]?.[0], "/workspace/backend", "[before] confirmed write must target /workspace/backend");
            assert.equal(sim.writes[0]?.[1], "package.json", "[before] confirmed write must target package.json");
            assert.match(sim.writes[0]?.[2] ?? "", /PendingMarkerOne/, "[before] written content must contain PendingMarkerOne");
            assert.match(await cdp.evalJson<string>("document.body.textContent || ''"), /已重新绑定到同目录连接并保存/);
            // Must stay IN-PLACE on package.json (NEVER jump back to unrelated studio!) and clear recovery bar + export button!
            await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");
            assert.equal(
              await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-disconnected-recovery-bar\"]'))"),
              false,
              "[before] disconnected recovery bar must clear after rebind save succeeds",
            );
            assert.equal(
              await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-recovery-export-btn\"]'))"),
              false,
              "[before] export button must clear once rebound online",
            );
          }

          // On `after` pass: test 409 conflict during rebind -> cancel -> moveforce (exits deadlock, 0 writes) -> force overwrite on live same-root target!
          if (label === "after") {
            sim.spawnLiveAgent({ localId: "reborn1", cwd: "/workspace/backend", title: "复连节点1", where: "复连 / 笔记" });
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-modal\"]'))");
            sim.mutateFile("/workspace/backend", "package.json", '{"foreign":"other-edit"}');
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"conflict-force-save-btn\"]'))");
            assert.equal(await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-rebind-modal\"]'))"), false, "[after] rebind modal must close when conflict modal opens");
            assert.equal(sim.writes.length, 0, "[after] 409 conflict must not overwrite disk");

            // 1) Cancel conflict -> closes modal, preserves draft, 0 writes
            await cdp.evalJson("[...document.querySelectorAll('[role=\"dialog\"] button')].find(b => (b.textContent || '').trim() === '取消').click()");
            await cdp.waitFor("!document.querySelector('[data-testid=\"conflict-force-save-btn\"]')");
            assert.equal(sim.writes.length, 0);
            assert.equal(await cdp.evalJson<boolean>("(document.body.innerText || '').includes('PendingMarkerOne')"), true);

            // 2) Moveforce: open conflict again, move reborn1 to /workspace/studio -> clicking 强制覆盖保存 MUST exit deadlock with 0 writes!
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"conflict-force-save-btn\"]'))");
            sim.moveOrRemoveAgent("reborn1", "/workspace/studio");
            await cdp.sleep(300);
            await cdp.evalJson("document.querySelector('[data-testid=\"conflict-force-save-btn\"]').click()");
            await cdp.waitFor("!document.querySelector('[data-testid=\"conflict-force-save-btn\"]')");
            assert.equal(sim.writes.length, 0, "[after-moveforce] moved target must perform 0 writes");
            assert.equal(await cdp.evalJson<boolean>("(document.body.innerText || '').includes('PendingMarkerOne')"), true);

            // 3) Force overwrite on fresh same-root target reborn2 -> writes once with force:true & stays IN-PLACE!
            sim.spawnLiveAgent({ localId: "reborn2", cwd: "/workspace/backend", title: "复连节点2", where: "复连2 / 笔记" });
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"conflict-force-save-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"conflict-force-save-btn\"]').click()");
            await cdp.waitFor("!document.querySelector('[data-testid=\"conflict-force-save-btn\"]')");
            await cdp.sleep(350);
            assert.equal(sim.writes.length, 1, "[after-force] confirmed force overwrite must write exactly once");
            assert.equal(sim.writeAttempts.at(-1)?.localId, "reborn2");
            assert.equal(sim.writeAttempts.at(-1)?.force, true);
            assert.match(sim.writes[0]?.[2] ?? "", /PendingMarkerOne/);
            await cdp.waitFor("(document.body.innerText || '').includes('PendingMarkerOne')");
            assert.equal(await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-disconnected-recovery-bar\"]'))"), false);
          }

          // On `list` pass: test 409 conflict during rebind -> click 重新加载最新内容 -> reads from reborn1 (NEVER dead fixture1!) & stays IN-PLACE!
          if (label === "list") {
            sim.spawnLiveAgent({ localId: "reborn1", cwd: "/workspace/backend", title: "复连重载节点", where: "复连 / 笔记" });
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]'))");
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-same-root-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]'))");
            sim.mutateFile("/workspace/backend", "package.json", '{"foreign":"other-edit"}');
            await cdp.evalJson("document.querySelector('[data-testid=\"file-rebind-confirm-btn\"]').click()");
            await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"conflict-force-save-btn\"]'))");
            await cdp.evalJson("[...document.querySelectorAll('[role=\"dialog\"] button')].find(b => (b.textContent || '').includes('重新加载最新内容')).click()");
            await cdp.waitFor("!document.querySelector('[data-testid=\"conflict-force-save-btn\"]')");
            await cdp.waitFor("(document.body.innerText || '').includes('other-edit')");
            assert.equal(sim.writes.length, 0, "[list-reload] reload must perform 0 writes");
            assert.equal(await cdp.evalJson<boolean>("(document.body.innerText || '').includes('PendingMarkerOne')"), false);
            assert.equal(await cdp.evalJson<boolean>("Boolean(document.querySelector('[data-testid=\"file-disconnected-recovery-bar\"]'))"), false);
          }

          assert.deepEqual(cdp.pageErrors, [], `[${label}] pageErrors: ${cdp.pageErrors.join("; ")}`);
          assert.deepEqual(cdp.consoleErrors, [], `[${label}] consoleErrors: ${cdp.consoleErrors.join("; ")}`);
        } finally {
          await cdp.close();
          await sim.close();
        }
      }
    } finally {
      await vite.close();
    }
  });
});
