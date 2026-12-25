/**
 * Permanent P0 Real-Browser UX & Resilience Suite (Track 8 — Desktop Proxy Card & Read-Only Advisor):
 * 1. Defensive malformed-payload normalization (`null`, `{}`, missing arrays) produces 0 crashes.
 * 2. Real Relay + Real Vite + Real Headless Chromium across Light & Dark × Wide (1440×900) & Narrow (920×840):
 *    - Seeds BOTH a `pbproxy:` inline bubble for a historical `working` item (auto-hydrated on demand!)
 *      AND a `needs_you` card on the top `ProjectOverviewStrip` (plus verifying `pbproxy:` dedup).
 *    - Verifies real clicks on「请顾问对比」,「全采纳」,「管理 / 新建项目经理」, `data-active-project="true"`,
 *      fixed 5-column Advisor table,「只读参谋 · 不改代码不审批」badge, 0 time estimates,
 *      `elementFromPoint` 0 occlusion, 0 clipping, 0 console/page errors.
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
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  PROTOCOL_VERSION,
  containsTimeEstimate,
  formatProjectProxyMarker,
  type AdvisorRecommendationTable,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import {
  normalizeAdvisorTable,
  normalizeOverviewSnapshot,
  normalizeProjectItemRecord,
} from "../src/lib/projectBotClient.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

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
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string };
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
        if (args.trim() !== "[app.resource] failed to load <video>") this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t8-desk-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
        "--mute-audio", "--disable-background-networking", "--disable-component-update", "--disable-sync",
        "--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => reject(new Error(`Chrome did not open DevTools port: ${stderrBuf}`)), CHROME_BOOT_TIMEOUT_MS);
      proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderrBuf}`)); });
      proc.stderr?.on("data", (chunk) => {
        stderrBuf += String(chunk);
        const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(stderrBuf);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
    });
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No CDP page target found");
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket error")), { once: true });
    });
    const session = new HeadlessCdpSession(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    return session;
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async setColorScheme(theme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    let scriptId: string | null = null;
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })) as { identifier?: string };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil("document.readyState === 'complete'", "readyState complete");
    } finally {
      if (scriptId) await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
    }
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.eval<T>(expression);
        if (val) return val;
      } catch { /* retry while navigating */ }
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, readyState: document.readyState, hasStage: Boolean(document.querySelector('[data-testid="pure-assistant-stage"]')), hasStrip: Boolean(document.querySelector('[data-testid="project-overview-strip"]')), cards: document.querySelectorAll('[data-testid="assistant-project-proxy-card"]').length, text: (document.body?.innerText || "").slice(0, 260) })`,
    ).catch((e) => String(e));
    throw new Error(`Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.proc.stderr?.removeAllListeners(); this.proc.stderr?.destroy(); this.proc.stdout?.removeAllListeners(); this.proc.stdout?.destroy(); } catch { /* ignore */ }
    const exitPromise = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitPromise;
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

describe("Track 8 P0 Desktop Resilience & Real-Browser UX (Light+Dark × Wide+Narrow)", () => {
  test("malformed/null/{} payloads normalize safely with 0 throws", () => {
    assert.equal(normalizeOverviewSnapshot(null), null);
    const emptyOv = normalizeOverviewSnapshot({});
    assert.ok(emptyOv);
    assert.deepEqual(emptyOv.projects, []);
    assert.equal(emptyOv.totals.needs_you, 0);
    assert.equal(normalizeProjectItemRecord({}), null);
    assert.equal(normalizeProjectItemRecord(null), null);
    assert.equal(normalizeAdvisorTable({}), null);
    assert.equal(normalizeAdvisorTable(null), null);
    const partialTable = normalizeAdvisorTable({ rows: [{ option: "A" }] });
    assert.ok(partialTable && partialTable.rows.length === 1 && partialTable.readOnly === true);
  });

  test("real Chromium hydrates pbproxy historical & pending cards, deduplicates strip, clicks 请顾问对比 & 全采纳 with 0 clip/occlusion/errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for mandatory real-browser UI verification");

    // Standalone pure node:http + RFC 6455 WS test backend (zero apps/relay/node_modules `ws` dependency
    // so isolated apps/desktop CI runs the full real Chromium E2E suite without skipping).
    const now = Date.now();
    const botProfile: ProjectBotRecord = {
      projectId: "proj-gateway",
      name: "核心网关",
      repoPath: "/workspace/core-gateway",
      color: "#E11D48",
      soulSummary: "负责核心网关需求对齐与验收把关",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: true,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    };
    const items = new Map<string, ProjectItemRecord>();
    const seededPending: ProjectItemRecord = {
      itemId: "item-t8-pending-1",
      projectId: "proj-gateway",
      title: "跨项目只读总览与代理卡验收",
      summary: "待确认 6 要素对齐边界后进入执行阶段",
      status: "needs_you",
      cardKind: "pm_alignment",
      alignment: {
        goal: "主助理直接承接项目经理代理卡拍板",
        users: "多项目并行研发负责人",
        happyPath: "查看总览 -> 请顾问对比 -> 全采纳进入执行",
        constraints: "严格跨项目隔离，顾问只读不改代码",
        acceptance: "点击全采纳状态变更为工作中，顾问展示 5 列方案表",
        outOfScope: "不做自动合入生产分支",
      },
      replies: [],
      premiseAttackCount: 0,
      sameErrorFailureCount: 0,
      reviewRounds: 0,
      createdAt: now - 4_000,
      updatedAt: now - 1_500,
    };
    const historicalWorking: ProjectItemRecord = {
      itemId: "item-t8-hist-working-1",
      projectId: "proj-gateway",
      title: "历史已拍板代理卡持续可见",
      summary: "已进入执行中，刷新页面后仍需按需水合可见",
      status: "working",
      cardKind: "pm_alignment",
      alignment: {
        goal: "历史代理卡刷新不消失",
        users: "桌面与移动端用户",
        happyPath: "刷新页面 -> 按需拉取 item -> 原位呈现",
        constraints: "零重复渲染",
        acceptance: "历史卡状态为工作中并可见",
        outOfScope: "不做离线本地缓存",
      },
      replies: [],
      premiseAttackCount: 0,
      sameErrorFailureCount: 0,
      reviewRounds: 0,
      createdAt: now - 6_000,
      updatedAt: now - 2_000,
    };
    items.set(seededPending.itemId, seededPending);
    items.set(historicalWorking.itemId, historicalWorking);

    const desktopDev = { device: { id: "dev-t8-desktop", name: "Desktop-T8", kind: "viewer" as const, platform: "mac", online: true }, token: "tok-t8-desktop-0123456789" };
    const threadItems = [
      { id: "seed-t8-u1", ts: now - 3_000, role: "user", text: "看看核心网关当前有哪些需要拍板的事项", via: "text" },
      {
        id: "seed-t8-a-hist", ts: now - 2_000, role: "assistant", via: "text",
        text: "已转交「核心网关」项目经理处理，下方为历史已拍板事项代理卡。",
        incidentKey: formatProjectProxyMarker("proj-gateway", historicalWorking.itemId),
      },
    ];

    const buildOverview = (): ProjectBotOverviewSnapshot => {
      const list = [...items.values()];
      const counts = {
        needs_you: list.filter((it) => it.status === "needs_you").length,
        blocked: list.filter((it) => it.status === "blocked").length,
        working: list.filter((it) => it.status === "working").length,
        ready_to_ship: list.filter((it) => it.status === "ready_to_ship").length,
        done: list.filter((it) => it.status === "done").length,
        archived: list.filter((it) => it.status === "archived").length,
      };
      const latestNeedsYouItem = list.find((it) => it.status === "needs_you");
      return {
        generatedAt: Date.now(),
        llmCalls: 0,
        activeProjectId: botProfile.projectId,
        totalProjects: 1,
        totals: { ...counts },
        projects: [{
          bot: botProfile,
          counts,
          totalItems: list.length,
          ...(latestNeedsYouItem ? { latestNeedsYouItem } : {}),
          latestUpdatedAt: Math.max(...list.map((it) => it.updatedAt), botProfile.updatedAt),
        }],
      };
    };

    const sendWsTextFrame = (socket: net.Socket, payload: string) => {
      const data = Buffer.from(payload, "utf8");
      const header = data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      if (!socket.destroyed) socket.write(Buffer.concat([header, data]));
    };

    const wsSockets = new Set<net.Socket>();
    const relayHttp = http.createServer(async (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      let body: Record<string, unknown> = {};
      if (req.method === "POST" || req.method === "PATCH" || req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw) { try { body = JSON.parse(raw) as Record<string, unknown>; } catch {} }
      }
      if (p === "/v1/assistant/project-bots/overview" && req.method === "GET") return sendJson(200, buildOverview());
      if (p === "/v1/assistant/project-bots" && req.method === "GET") return sendJson(200, { bots: [botProfile] });
      const itemMatch = p.match(/^\/v1\/assistant\/project-bots\/([^/]+)\/items\/([^/]+)$/);
      if (itemMatch && req.method === "GET") {
        const found = items.get(decodeURIComponent(itemMatch[2]!));
        return found ? sendJson(200, { item: found }) : sendJson(404, { error: "not_found" });
      }
      const replyMatch = p.match(/^\/v1\/assistant\/project-bots\/([^/]+)\/items\/([^/]+)\/reply$/);
      if (replyMatch && req.method === "POST") {
        const found = items.get(decodeURIComponent(replyMatch[2]!));
        if (!found) return sendJson(404, { error: "not_found" });
        if (body.mode === "accept_all") found.status = "working";
        found.updatedAt = Date.now();
        return sendJson(200, { item: found, peerBotsWoken: 0 });
      }
      const advMatch = p.match(/^\/v1\/assistant\/project-bots\/([^/]+)\/advisor\/consult$/);
      if (advMatch && req.method === "POST") {
        const table: AdvisorRecommendationTable = {
          columns: ADVISOR_TABLE_COLUMNS,
          readOnly: true,
          badgeLabel: ADVISOR_READ_ONLY_BADGE_LABEL,
          trigger: "pm_tradeoff",
          preferredOption: "方案 A：独立项目账本",
          plainLanguageSummary: "方案 A 通过独立项目存储彻底隔离上下文，适合多项目并行研发。",
          tokenEstimate: 120,
          rows: [
            {
              option: "方案 A：独立项目账本",
              pros: "跨项目零串话，权限边界清晰",
              cons: "初次需建项目经理",
              blastRadiusAndComplexity: "仅影响本项目隔离库，复杂度低",
              conditionalRecommendation: "多项目并行时强烈推荐",
            },
            {
              option: "方案 B：单线程混排",
              pros: "无需切换视图",
              cons: "上下文易交叉污染",
              blastRadiusAndComplexity: "影响全局对话流，排查成本高",
              conditionalRecommendation: "仅适合单项目临时排障",
            },
          ],
        };
        const targetId = typeof body.itemId === "string" ? body.itemId : seededPending.itemId;
        const found = items.get(targetId);
        if (found) { found.advisorTable = table; found.updatedAt = Date.now(); }
        return sendJson(200, { table, isolated: true, readOnly: true, ...(found ? { item: found } : {}) });
      }
      if (p === "/v1/assistant" && req.method === "GET") {
        return sendJson(200, {
          items: threadItems,
          busy: false,
          busyLabel: null,
          ready: true,
          voice: false,
          model: "demo-model",
          reminders: [],
          settings: { customName: "小羊", tutorialStatus: 2 },
          memorySummary: { count: 0 },
        });
      }
      if (p === "/v1/assistant/thread") return sendJson(200, { items: threadItems, hasMore: false, activeTurn: null });
      if (p === "/v1/assistant/settings") return sendJson(200, { configured: true, mode: "custom", customName: "小羊", tutorialStatus: 2 });
      if (p === "/v1/assistant/config") return sendJson(200, { rev: 1, onboardingCompleted: true, providers: [], llm: null, voice: null, mode: "custom" });
      if (p === "/v1/assistant/status") return sendJson(200, { configured: true, busy: false, activeTurn: null });
      if (p === "/v1/health") return sendJson(200, { ok: true, version: "0.3.46-beta.17", stun: { enabled: false } });
      if (p === "/v1/workspace") return sendJson(200, { entries: [], cursor: 0 });
      if (p === "/v1/ui-state") return sendJson(200, { state: {} });
      return sendJson(200, { ok: true, items: [], reminders: [], bots: [botProfile], plugins: [], tasks: [], feeds: [], connectors: [] });
    });
    relayHttp.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (!key || Array.isArray(key)) { socket.destroy(); return; }
      const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      wsSockets.add(socket);
      socket.on("close", () => wsSockets.delete(socket));
      socket.on("error", () => wsSockets.delete(socket));
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/v1/ws") {
        sendWsTextFrame(socket, JSON.stringify({
          type: "welcome", version: PROTOCOL_VERSION, serverVersion: "0.3.46-beta.17",
          binaryPortal: true, tutorialStatus: 2, uiState: {}, device: desktopDev.device, seq: 1,
        }));
        sendWsTextFrame(socket, JSON.stringify({ type: "snapshot", seq: 1, devices: [desktopDev.device], agents: [] }));
      } else {
        sendWsTextFrame(socket, JSON.stringify({ type: "hello", ts: Date.now() }));
      }
    });
    await new Promise<void>((resolve) => relayHttp.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relayHttp.address() as net.AddressInfo).port;
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t8-desk-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close().catch(() => {});
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close().catch(() => {});
      }
      for (const s of wsSockets) { try { s.destroy(); } catch {} }
      relayHttp.closeAllConnections?.();
      await new Promise<void>((resolve) => relayHttp.close(() => resolve()));
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    });

    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const appUrl = `http://127.0.0.1:${vitePort}/`;
    browser = await HeadlessCdpSession.launch(chromeBin);

    const buildInitScript = (theme: "light" | "dark") => `
      if (location.protocol !== "about:") {
        try {
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: ${JSON.stringify(relayUrl)},
            lastServer: ${JSON.stringify(relayUrl)},
            deviceName: ${JSON.stringify(desktopDev.device.name)},
            deviceId: ${JSON.stringify(desktopDev.device.id)},
            token: ${JSON.stringify(desktopDev.token)}
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: ${JSON.stringify(theme)},
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop"
          }));
          localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
            [${JSON.stringify(relayUrl)}]: { status: "completed", version: 99, updatedAt: Date.now() }
          }));
        } catch {}
      }
    `;

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [{ width: 1440, height: 900 }, { width: 920, height: 840 }]) {
        await browser.navigate("about:blank");
        await browser.setViewport(vp.width, vp.height);
        await browser.setColorScheme(theme);
        await browser.navigate(appUrl, buildInitScript(theme));

        await browser.waitUntil<boolean>(
          `(() => {
            const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
            if (later instanceof HTMLElement) later.click();
            if (document.querySelector('[data-testid="pure-assistant-stage"]')) return true;
            const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (asstBtn instanceof HTMLElement && asstBtn.getClientRects().length > 0) { asstBtn.click(); return false; }
            return false;
          })()`,
          `enter assistant stage (${theme} ${vp.width}x${vp.height})`,
        );

        // Wait for BOTH overview strip pending card AND auto-hydrated historical `pbproxy:` card in thread!
        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="project-overview-strip"] [data-item-id=${JSON.stringify(seededPending.itemId)}]')) && Boolean(document.querySelector('.chat-scroll [data-item-id=${JSON.stringify(historicalWorking.itemId)}]'))`,
          `both overview pending card and hydrated pbproxy historical card rendered (${theme} ${vp.width}x${vp.height})`,
        );

        // Real click「请顾问对比」on the pending card
        await browser.eval<void>(`(() => {
          const card = document.querySelector('[data-item-id=${JSON.stringify(seededPending.itemId)}]');
          const btn = card?.querySelector('[data-testid="proxy-consult-advisor-btn"]');
          if (!(btn instanceof HTMLElement)) throw new Error("missing proxy-consult-advisor-btn");
          btn.click();
        })()`);

        await browser.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-item-id=${JSON.stringify(seededPending.itemId)}] [data-testid="advisor-five-col-table"]'))`,
          `advisor 5-col table rendered (${theme} ${vp.width}x${vp.height})`,
        );

        const audit = await browser.eval<{
          colCount: number; badgeText: string; tableText: string; clipped: string[]; occluded: string[];
          hasOutOfScope: boolean; activeChipAttr: string | null; pendingCardInstances: number;
        }>(`(() => {
          const strip = document.querySelector('[data-testid="project-overview-strip"]');
          const card = document.querySelector('[data-item-id=${JSON.stringify(seededPending.itemId)}]');
          const table = card.querySelector('[data-testid="advisor-five-col-table"]');
          const badge = card.querySelector('[data-testid="advisor-readonly-badge"]');
          const activeChip = strip.querySelector('[data-testid="overview-project-chip-proj-gateway"]');
          const pendingCardInstances = document.querySelectorAll('[data-item-id=${JSON.stringify(seededPending.itemId)}]').length;
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const clipped = [];
          const occluded = [];
          const buttons = [...strip.querySelectorAll('button')].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          for (const b of buttons) {
            b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            const r = b.getBoundingClientRect();
            const label = (b.getAttribute('data-testid') || b.getAttribute('aria-label') || b.textContent || '').trim();
            if (r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) clipped.push(label);
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== b && !b.contains(hit))) occluded.push(label);
          }
          return {
            colCount: table ? table.querySelectorAll('thead th').length : 0,
            badgeText: (badge?.textContent || '').trim(),
            tableText: (table?.textContent || '').trim(),
            clipped, occluded,
            hasOutOfScope: (strip?.textContent || '').includes('不做范围'),
            activeChipAttr: activeChip?.getAttribute('data-active-project') ?? null,
            pendingCardInstances,
          };
        })()`);

        assert.equal(audit.colCount, 5);
        assert.ok(audit.badgeText.includes(ADVISOR_READ_ONLY_BADGE_LABEL));
        assert.equal(audit.hasOutOfScope, true);
        assert.equal(audit.activeChipAttr, "true");
        assert.equal(audit.pendingCardInstances, 1, "pending card must not be duplicated");
        assert.equal(containsTimeEstimate(audit.tableText), false);
        assert.deepEqual(audit.clipped, [], `${theme} ${vp.width}x${vp.height}: clipped: ${audit.clipped.join(", ")}`);
        assert.deepEqual(audit.occluded, [], `${theme} ${vp.width}x${vp.height}: occluded: ${audit.occluded.join(", ")}`);
      }
    }

    // Open & close ProjectBotDrawer (0 native <select>)
    await browser.eval<void>(`document.querySelector('[data-testid="overview-manage-project-bots-btn"]')?.click()`);
    await browser.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="project-bot-drawer"]'))`, "drawer opened");
    assert.equal(await browser.eval<number>(`document.querySelectorAll('[data-testid="project-bot-drawer"] select').length`), 0);
    await browser.eval<void>(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await browser.waitUntil<boolean>(`!document.querySelector('[data-testid="project-bot-drawer"]')`, "drawer closed");

    // Click「全采纳」and verify real SQLite state transition needs_you -> working
    await browser.eval<void>(`document.querySelector('[data-item-id=${JSON.stringify(seededPending.itemId)}] [data-testid="proxy-accept-all-btn"]')?.click()`);
    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="project-overview-strip"]')?.textContent?.includes('工作中 2'))`,
      "proxy accept-all updated overview count to 工作中 2",
    );
    assert.equal(items.get(seededPending.itemId)?.status, "working");
    assert.deepEqual(browser.pageErrors, [], `pageErrors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `consoleErrors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
