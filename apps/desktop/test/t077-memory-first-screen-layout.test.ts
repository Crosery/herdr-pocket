/**
 * Real Headless Chromium visual-geometry & end-to-end functional regression suite
 * for the Assistant Memory first-screen visual declutter overhaul across:
 *   - 320x680 Light (H5 MobileAppShell -> topbar "记忆")
 *   - 390x844 Dark  (H5 MobileAppShell -> topbar "记忆")
 *   - 1440x900 Light (Desktop AssistantSettings subTab="memories")
 *
 * Verifies:
 *   1. Empty state (0 memories): zero stat cards, zero all-zero filter pills, zero competing quick-add bar.
 *   2. Single-memory first screen: collapsed 1-line overview bar, 1st memory card + full fact + edit/delete
 *      buttons visible & hit-testable inside the initial viewport without scrolling, and zero multi-place
 *      repetition of "尚未召回" / "高命中".
 *   3. Expanded overview: real hit-rate metrics (#1819), single deduplicated filter row, working 1-click
 *      hit-efficiency & category filters, sort, and maintenance actions.
 *   4. Single unified "+ 新建" in-place create form, inline edit, search, graph switch, delete, and
 *      1-click back preserving assistant draft with zero console/page errors and zero overflow.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

/** Maximum time to wait for headless Chromium DevTools port file on loaded CI hosts. */
const CHROME_BOOT_TIMEOUT_MS = 20_000;
/** Maximum time to wait for Vite dev server to compile and boot the full desktop module graph. */
const HARNESS_BOOT_TIMEOUT_MS = 40_000;
/** Maximum time to wait for an individual CDP command or DOM assertion. */
const CDP_STEP_TIMEOUT_MS = 15_000;
/** Poll interval when awaiting asynchronous DOM state in headless Chromium. */
const CDP_POLL_INTERVAL_MS = 35;
/** Maximum collapsed summary bar height so the overview never steals first-screen space. */
const MAX_COLLAPSED_OVERVIEW_HEIGHT_PX = 52;
/** Minimum readable search box width on narrow 320/390px viewports. */
const MIN_NARROW_SEARCH_WIDTH_PX = 140;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to bind ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
  );
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

class SimpleCdp {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params.args ?? []));
      }
    });
  }

  static async launch(bin: string): Promise<SimpleCdp> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-mem-ui-cdp-"));
    const proc = spawn(
      bin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--disable-background-networking",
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
        clearTimeout(t);
        clearInterval(p);
        if (err) reject(err);
        else resolve(val!);
      };
      const t = setTimeout(() => finish(new Error(`Chrome boot timeout: ${stderr.slice(0, 200)}`)), CHROME_BOOT_TIMEOUT_MS);
      const p = setInterval(() => {
        const f = path.join(userDataDir, "DevToolsActivePort");
        if (!fs.existsSync(f)) return;
        const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
        if (Number.isInteger(n) && n > 0) finish(null, n);
      }, CDP_POLL_INTERVAL_MS);
      proc.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (m?.[1]) finish(null, Number(m[1]));
      });
      proc.on("error", (e) => finish(e));
      proc.on("exit", (code) => finish(new Error(`Chrome exit ${code}`)));
    });
    let wsUrl: string | undefined;
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline && !wsUrl) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        wsUrl = (list.find((x) => x.type === "page") ?? list[0])?.webSocketDebuggerUrl;
      } catch {
        // retry until DevTools JSON endpoint responds
      }
      if (!wsUrl) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    assert.ok(wsUrl, "missing page WS url");
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("WS error")), { once: true });
    });
    const session = new SimpleCdp(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      t.unref?.();
      this.pending.set(id, {
        timer: t,
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number, mobile: boolean): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile,
    });
  }

  async capturePng(outPath: string): Promise<void> {
    const res = (await this.send("Page.captureScreenshot", { format: "png" })) as { data?: string };
    assert.ok(res.data, "missing screenshot payload");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, "base64"));
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(
      `Timed out waiting for ${label} (pageErrors=${JSON.stringify(this.pageErrors)}, consoleErrors=${JSON.stringify(this.consoleErrors)})`,
    );
  }

  async close(): Promise<void> {
    for (const slot of this.pending.values()) clearTimeout(slot.timer);
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
    const exitDone = this.proc.exitCode !== null || this.proc.killed
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_000);
          t.unref?.();
          this.proc.once("exit", () => { clearTimeout(t); resolve(); });
        });
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore kill errors
    }
    await exitDone;
    this.proc.stderr?.removeAllListeners();
    this.proc.stderr?.destroy();
    this.proc.unref();
    fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const VIRTUAL_HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__mem_ui_harness__.tsx"></script></body>
</html>`;

const VIRTUAL_HARNESS_TSX = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/assistant-call.css";
import "/src/styles/assistant-memory.css";
import "/src/styles/assistant-memory-studio.css";
import "/src/styles/models.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-compact-header.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell, type MobileTabId } from "/src/mobile/MobileAppShell.tsx";
import { MobileAssistantConfigPanel } from "/src/components/AssistantPhoneConfigSubPages.tsx";
import type { AssistantConfigDeepLink } from "/src/lib/phoneNavigation.ts";
import { assistantConfigStore, assistantMemoryStore, assistantStore } from "/src/lib/assistant.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";

interface MockNode {
  id: string;
  fact: string;
  summary: string;
  category: string;
  tags: string[];
  temporalKind: "stable_preference" | "commitment" | "understanding" | "episodic" | "current_state";
  authority: "owner" | "inferred";
  validity: "current" | "needs_review" | "disputed" | "historical";
  confidence: number;
  sourceCount: number;
  attention: number;
  tier: "hot" | "warm" | "cold" | "dormant";
  pinned: boolean;
  version: number;
  recallCount: number;
  usefulCount: number;
  lastRecalledAt?: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

const serverState = {
  nodes: [] as MockNode[],
  edges: [] as Array<{ id: string; sourceId: string; targetId: string; relation: string; weight: number }>,
  nextId: 100,
};

function buildStats(nodes: MockNode[]) {
  const active = nodes.filter((n) => n.validity !== "historical");
  const totalRecalls = active.reduce((acc, n) => acc + n.recallCount, 0);
  const totalUseful = active.reduce((acc, n) => acc + n.usefulCount, 0);
  const recalledNodes = active.filter((n) => n.recallCount > 0 || n.usefulCount > 0).length;
  const neverRecalledNodes = active.filter((n) => n.recallCount === 0 && n.usefulCount === 0).length;
  const usefulNodes = active.filter((n) => n.usefulCount > 0).length;
  const highHitNodes = active.filter((n) => n.usefulCount > 0 && (n.recallCount === 0 || n.usefulCount / n.recallCount >= 0.4)).length;
  const needsVerificationNodes = active.filter((n) => n.recallCount > 0 && n.usefulCount / n.recallCount < 0.4).length;
  const unhitNodes = active.filter((n) => n.usefulCount === 0).length;
  return {
    totalNodes: nodes.length,
    totalEdges: serverState.edges.length,
    activeNodes: active.length,
    byTier: { hot: active.length, warm: 0, cold: 0, dormant: 0 },
    byValidity: { current: active.length, needs_review: 0, disputed: 0, historical: nodes.length - active.length },
    pinnedCount: active.filter((n) => n.pinned).length,
    revision: serverState.nextId,
    engine: "rust-wasm",
    indexBuildMs: 1.0,
    lastQueryMs: 0.3,
    recalledNodes,
    neverRecalledNodes,
    durableNodes: active.length,
    transientNodes: 0,
    coreNodes: active.length,
    archivalNodes: 0,
    usefulNodes,
    unhitNodes,
    highHitNodes,
    needsVerificationNodes,
    totalRecalls,
    totalUseful,
    totalRecallHits: totalRecalls,
    totalUsefulHits: totalUseful,
    utilizationRatePct: totalRecalls > 0 ? Math.round((totalUseful / totalRecalls) * 100) : 0,
    recalledRatePct: active.length > 0 ? Math.round((recalledNodes / active.length) * 100) : 0,
    effectiveUtilizationPct: active.length > 0 ? Math.round((usefulNodes / active.length) * 100) : 0,
  };
}

function syncStoreFromServer() {
  assistantMemoryStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: null,
    nodes: [...serverState.nodes] as never,
    edges: [...serverState.edges] as never,
    stats: buildStats(serverState.nodes) as never,
  }));
}

const MOCK_CONFIG = {
  rev: 1,
  name: "小羊",
  firstConversation: "established",
  executionMode: "model",
  onboardingCompleted: true,
  edited: false,
  voice: { provider: "off", url: "", model: "gpt-realtime", voice: "marin", hasKey: false },
  providers: [{ id: "fixture-provider", label: "Fixture", protocol: "openai", baseUrl: "https://api.pocket.example.com/v1", key: { set: true, from: "phone" }, from: "phone" }],
  models: [{ provider: "fixture-provider", model: "fixture" }],
};

const origFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method || "GET").toUpperCase();
  if (url.includes("/v1/assistant/config")) {
    return new Response(JSON.stringify(MOCK_CONFIG), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.includes("/v1/assistant/memories/search")) {
    const u = new URL(url, window.location.origin);
    let q = (u.searchParams.get("q") || u.searchParams.get("query") || "").trim().toLowerCase();
    if (!q && init?.body) {
      try {
        const parsed = JSON.parse(String(init.body)) as { query?: string; q?: string };
        q = String(parsed.query || parsed.q || "").trim().toLowerCase();
      } catch {
        // ignore invalid body
      }
    }
    const hits = serverState.nodes
      .filter((n) => !q || n.fact.toLowerCase().includes(q) || n.summary.toLowerCase().includes(q))
      .map((node) => ({ node, score: 0.92, hop: 0, viaNodeIds: [], viaEdgeIds: [] }));
    return new Response(JSON.stringify({ hits, stats: buildStats(serverState.nodes) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/assistant/memories") && method === "GET") {
    return new Response(
      JSON.stringify({ nodes: serverState.nodes, edges: serverState.edges, stats: buildStats(serverState.nodes) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.includes("/v1/assistant/memories") && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Partial<MockNode>;
    const now = Date.now();
    const node: MockNode = {
      id: "mem-" + String(++serverState.nextId),
      fact: String(body.fact || "").trim(),
      summary: String(body.summary || "").trim() || String(body.fact || "").trim().slice(0, 18),
      category: String(body.category || "偏好"),
      tags: Array.isArray(body.tags) ? body.tags : [],
      temporalKind: body.temporalKind || "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.95,
      sourceCount: 1,
      attention: 0.85,
      tier: "hot",
      pinned: Boolean(body.pinned),
      version: 1,
      recallCount: 0,
      usefulCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    serverState.nodes = [node, ...serverState.nodes];
    return new Response(JSON.stringify({ node, stats: buildStats(serverState.nodes) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  const idMatch = new RegExp("/v1/assistant/memories/([^/?#]+)").exec(url);
  if (idMatch && (method === "PATCH" || method === "PUT")) {
    const id = decodeURIComponent(idMatch[1]!);
    const body = JSON.parse(String(init?.body ?? "{}")) as Partial<MockNode>;
    const idx = serverState.nodes.findIndex((n) => n.id === id);
    if (idx >= 0) {
      const updated = { ...serverState.nodes[idx]!, ...body, updatedAt: Date.now() };
      serverState.nodes[idx] = updated;
      return new Response(JSON.stringify({ node: updated, stats: buildStats(serverState.nodes) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
  }
  if (idMatch && method === "DELETE") {
    const id = decodeURIComponent(idMatch[1]!);
    serverState.nodes = serverState.nodes.filter((n) => n.id !== id);
    return new Response(JSON.stringify({ ok: true, stats: buildStats(serverState.nodes) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/")) {
    return new Response(JSON.stringify({ ok: true, items: [], prompts: [], rooms: [], bots: [], events: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return origFetch(input, init);
};

settingsStore.set((prev) => ({
  ...prev,
  server: window.location.origin,
  token: "mem-ui-token",
  deviceId: "device-mem-ui",
  mobileUiV3: false,
  theme: "light",
  textScale: 1,
}));
liveStore.set((prev) => ({ ...prev, link: "online", devices: {}, agents: {} }));
assistantStore.set((prev) => ({ ...prev, loaded: true, items: [], model: "fixture-provider/fixture" }));
assistantConfigStore.set((prev) => ({ ...prev, loaded: true, config: MOCK_CONFIG as never }));
syncStoreFromServer();

type HarnessMode = "mobile" | "desktop";
let setHarnessGlobal: ((patch: { mode?: HarnessMode; tab?: MobileTabId; theme?: "light" | "dark" }) => void) | null = null;

function HarnessApp() {
  const [mode, setMode] = useState<HarnessMode>("mobile");
  const [tab, setTab] = useState<MobileTabId>("assistant");
  const [desktopTab, setDesktopTab] = useState<AssistantConfigDeepLink>("memories");
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    settingsStore.set((prev) => ({ ...prev, theme }));
  }, [theme]);

  useEffect(() => {
    setHarnessGlobal = (patch) => {
      if (patch.mode !== undefined) setMode(patch.mode);
      if (patch.tab !== undefined) setTab(patch.tab);
      if (patch.theme !== undefined) setTheme(patch.theme);
      setDesktopTab("memories");
    };
    (window as unknown as { __MEM_UI_READY__?: boolean }).__MEM_UI_READY__ = true;
  }, []);

  return (
    <ToastProvider>
      <div style={{ height: "100vh", width: "100vw", display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--bg)" }}>
        {mode === "mobile" ? (
          <MobileAppShell
            tab={tab}
            onTab={setTab}
            selectedAgentKey={null}
            onSelectAgent={() => undefined}
            workbenchAgent={null}
            onOpenWorkbench={() => undefined}
            onPairPhone={() => undefined}
            onConnectRelay={() => undefined}
            banner={null}
            overlays={null}
            fontSize="14px"
          />
        ) : (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "20px 28px", boxSizing: "border-box" }}>
            <div style={{ maxWidth: 1080, marginInline: "auto" }}>
              <MobileAssistantConfigPanel subTab={desktopTab} onSubTab={setDesktopTab} />
            </div>
          </div>
        )}
      </div>
    </ToastProvider>
  );
}

(window as unknown as Record<string, unknown>).__MEM_API__ = {
  setMode(mode: HarnessMode, theme: "light" | "dark", tab: MobileTabId = "assistant") {
    setHarnessGlobal?.({ mode, theme, tab });
  },
  seedNodes(nodes: MockNode[]) {
    serverState.nodes = nodes.map((n) => ({ ...n }));
    serverState.edges = [];
    syncStoreFromServer();
  },
  scrollTopZero() {
    document.querySelectorAll<HTMLElement>(".mp-scroll, .amm-list-col").forEach((el) => { el.scrollTop = 0; });
    window.scrollTo(0, 0);
  },
  setInput(selector: string, value: string) {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (!el) return false;
    el.focus();
    const proto = el.tagName === "TEXTAREA"
      ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")
      : Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    proto?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === value;
  },
  click(selector: string) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return false;
    el.click();
    return true;
  },
  getComposerValue() {
    return document.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
  },
  auditFirstScreen() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bodyText = document.body.innerText || "";
    const countPhrase = (phrase: string) => {
      let count = 0;
      let idx = 0;
      while ((idx = bodyText.indexOf(phrase, idx)) !== -1) {
        count += 1;
        idx += phrase.length;
      }
      return count;
    };
    const rectOf = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        left: Math.round(r.left),
        top: Math.round(r.top),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
        width: Math.round(r.width),
        height: Math.round(r.height),
        inViewport: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 && r.right <= vw + 0.5 && r.bottom <= vh + 0.5,
        hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
      };
    };
    const overviewEl = document.querySelector<HTMLDetailsElement>('[data-testid="memory-overview-disclosure"]');
    const root = document.querySelector<HTMLElement>('[data-testid="assistant-memory-pane"]');
    const visibleFilterButtonsMatching = (label: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid="memory-overview-panel"] button'))
        .filter((b) => b.offsetWidth > 0 && b.offsetHeight > 0 && b.innerText.includes(label))
        .length;
    return {
      vw,
      vh,
      overflowX: root ? Math.max(0, root.scrollWidth - root.clientWidth) : 999,
      hasOverview: Boolean(overviewEl),
      overviewOpen: Boolean(overviewEl?.open),
      overviewSummaryRect: rectOf('[data-testid="memory-overview-toggle"]'),
      hasQuickAddBar: Boolean(document.querySelector('[data-testid="memory-quick-add-form"]')),
      visibleFilterCount: Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="memory-filter-"]')).filter((e) => e.offsetWidth > 0).length,
      visibleCatCount: Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="memory-studio-cat-"]')).filter((e) => e.offsetWidth > 0).length,
      visibleHitrateHero: Boolean(document.querySelector<HTMLElement>('[data-testid="memory-hitrate-hero"]')?.offsetWidth),
      searchRect: rectOf('[data-testid="memory-search-input"]'),
      createBtnRect: rectOf('[data-testid="memory-create-btn"]'),
      firstItemRect: rectOf('[data-testid^="memory-list-item-"]'),
      detailFactRect: rectOf('.amm-detail-fact'),
      editBtnRect: rectOf('[data-testid="memory-edit-btn"]'),
      deleteBtnRect: rectOf('[data-testid="memory-delete-btn"]'),
      neverRecalledTextCount: countPhrase("尚未召回"),
      highHitTextCount: countPhrase("高命中"),
      singleTitleCount: countPhrase("周报偏好"),
      singleFactCount: countPhrase("整理周报时先列结论，再附两条案例。"),
      zeroUsageCount: countPhrase("采用 0 次 · 召回 0 次"),
      detailPanelCount: document.querySelectorAll('[data-testid="assistant-memory-detail"]').length,
      visibleHighHitBtns: visibleFilterButtonsMatching("高命中"),
      visibleNeverRecalledBtns: visibleFilterButtonsMatching("尚未召回"),
      hitrateText: document.querySelector('[data-testid="memory-hitrate-hero"]')?.textContent || "",
      itemCount: document.querySelectorAll('[data-testid^="memory-list-item-"]').length,
      bodyText,
    };
  },
};

const rootEl = document.getElementById("root")!;
const win = window as unknown as { __MEM_UI_ROOT__?: ReturnType<typeof createRoot> };
(win.__MEM_UI_ROOT__ ??= createRoot(rootEl)).render(<HarnessApp />);
`;

describe("Real Headless Chrome: Memory First-Screen Visual Declutter & Full Functional E2E", () => {
  test("verifies 0-memory empty state, 1-memory first-screen visibility, expanded hit-rate/filters, and full CRUD across 320/390/1440", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available");
      return;
    }

    const shotDir = process.env.MEMORY_QA_SHOT_DIR?.trim() || null;
    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: SimpleCdp | null = null;

    const now = Date.now();
    const singleMemory = [
      {
        id: "mem-single-1",
        fact: "整理周报时先列结论，再附两条案例。",
        summary: "周报偏好",
        category: "偏好",
        tags: ["周报"],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.95,
        sourceCount: 1,
        attention: 0.9,
        tier: "hot",
        pinned: false,
        version: 1,
        recallCount: 0,
        usefulCount: 0,
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
      },
    ];

    const multiMemories = [
      {
        ...singleMemory[0]!,
        id: "mem-high-1",
        fact: "发版前必须执行真实浏览器回归测试并保存截图。",
        summary: "发版回归规则",
        category: "规则",
        temporalKind: "commitment",
        pinned: true,
        recallCount: 10,
        usefulCount: 8,
        lastRecalledAt: now - 10_000,
        lastUsedAt: now - 10_000,
      },
      {
        ...singleMemory[0]!,
        id: "mem-never-1",
        fact: "整理周报时先列结论，再附两条案例。",
        summary: "周报偏好",
        category: "偏好",
        recallCount: 0,
        usefulCount: 0,
      },
    ];

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        logLevel: "error",
        server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
        plugins: [
          {
            name: "t32-memory-first-screen-harness",
            resolveId(id) {
              if (id === "/__mem_ui_harness__.tsx") return id;
              return null;
            },
            load(id) {
              if (id === "/__mem_ui_harness__.tsx") return VIRTUAL_HARNESS_TSX;
              return null;
            },
            configureServer(srv) {
              srv.middlewares.use(async (req, res, next) => {
                if (req.url === "/__mem_ui_harness__.html") {
                  const html = await srv.transformIndexHtml(req.url, VIRTUAL_HARNESS_HTML);
                  res.statusCode = 200;
                  res.setHeader("content-type", "text/html; charset=utf-8");
                  res.end(html);
                  return;
                }
                next();
              });
            },
          },
        ],
      });
      await vite.listen();

      cdp = await SimpleCdp.launch(chromeBin);
      await cdp.setViewport(320, 680, true);
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/__mem_ui_harness__.html` });
      await cdp.waitUntil<boolean>("window.__MEM_UI_READY__ === true", "memory harness boot", HARNESS_BOOT_TIMEOUT_MS);

      const matrix = [
        { tag: "320-light", mode: "mobile" as const, width: 320, height: 680, mobile: true, theme: "light" as const },
        { tag: "320-dark", mode: "mobile" as const, width: 320, height: 680, mobile: true, theme: "dark" as const },
        { tag: "390-light", mode: "mobile" as const, width: 390, height: 844, mobile: true, theme: "light" as const },
        { tag: "390-dark", mode: "mobile" as const, width: 390, height: 844, mobile: true, theme: "dark" as const },
        { tag: "1440-light", mode: "desktop" as const, width: 1440, height: 900, mobile: false, theme: "light" as const },
        { tag: "1440-dark", mode: "desktop" as const, width: 1440, height: 900, mobile: false, theme: "dark" as const },
      ];

      for (const vp of matrix) {
        await cdp.setViewport(vp.width, vp.height, vp.mobile);
        await cdp.eval(`window.__MEM_API__.seedNodes([])`);
        await cdp.eval(`window.__MEM_API__.setMode(${JSON.stringify(vp.mode)}, ${JSON.stringify(vp.theme)}, "assistant")`);

        if (vp.mode === "mobile") {
          await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="assistant-memory-shortcut"]'))`, `${vp.tag} assistant ready`);
          assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.setInput("textarea", "留住这段草稿")`), true);
          assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="assistant-memory-shortcut"]')`), true);
          await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="phone-memo-list-more"]') || document.querySelector('[data-testid="memory-search-input"]'))`, `${vp.tag} memo modal ready`);
          if (await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="phone-memo-list-more"]'))`)) {
            assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="phone-memo-list-more"]')`), true);
            await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="phone-memo-open-mesh-list"]'))`, `${vp.tag} memo mesh entry`);
            assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="phone-memo-open-mesh-list"]')`), true);
          }
        }
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-search-input"]'))`, `${vp.tag} memory pane ready`);
        await cdp.eval(`window.__MEM_API__.scrollTopZero(); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        // --- 1. Empty State (0 memories): zero stat cards, zero all-zero filter rows, zero dual quick-add ---
        const emptyAudit = await cdp.eval<ReturnType<any>>(`window.__MEM_API__.auditFirstScreen()`);
        assert.equal(emptyAudit.hasOverview, false, `${vp.tag} empty state must hide overview/stats`);
        assert.equal(emptyAudit.visibleHitrateHero, false, `${vp.tag} empty state must show 0 stat cards`);
        assert.equal(emptyAudit.visibleFilterCount, 0, `${vp.tag} empty state must show 0 all-zero filter pills`);
        assert.equal(emptyAudit.visibleCatCount, 0, `${vp.tag} empty state must show 0 all-zero category pills`);
        assert.equal(emptyAudit.hasQuickAddBar, false, `${vp.tag} must not show competing quick-add bar`);
        assert.ok(emptyAudit.searchRect && emptyAudit.searchRect.width >= MIN_NARROW_SEARCH_WIDTH_PX, `${vp.tag} search input width`);
        assert.equal(emptyAudit.createBtnRect?.inViewport, true, `${vp.tag} create btn visible in empty state`);
        assert.equal(emptyAudit.createBtnRect?.hitSelf, true, `${vp.tag} create btn hitSelf`);
        assert.ok(emptyAudit.overflowX <= 1, `${vp.tag} empty overflowX=${emptyAudit.overflowX}`);
        if (shotDir) await cdp.capturePng(path.join(shotDir, `${vp.tag}-empty.png`));

        // --- 2. Single Memory First Screen: collapsed 1-line bar + memory fact & edit/delete visible inside viewport ---
        await cdp.eval(`window.__MEM_API__.seedNodes(${JSON.stringify(singleMemory)})`);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-list-item-mem-single-1"]'))`, `${vp.tag} single memory mounted`);
        await cdp.eval(`window.__MEM_API__.scrollTopZero(); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const singleAudit = await cdp.eval<ReturnType<any>>(`window.__MEM_API__.auditFirstScreen()`);
        assert.equal(singleAudit.hasOverview, true, `${vp.tag} overview bar present`);
        assert.equal(singleAudit.overviewOpen, false, `${vp.tag} overview must default collapsed`);
        assert.ok(
          singleAudit.overviewSummaryRect && singleAudit.overviewSummaryRect.height <= MAX_COLLAPSED_OVERVIEW_HEIGHT_PX,
          `${vp.tag} collapsed overview bar too tall: ${JSON.stringify(singleAudit.overviewSummaryRect)}`,
        );
        assert.equal(singleAudit.hasQuickAddBar, false, `${vp.tag} zero competing quick-add bar`);
        assert.equal(singleAudit.visibleHitrateHero, false, `${vp.tag} stat cards collapsed by default`);
        assert.equal(singleAudit.visibleFilterCount, 0, `${vp.tag} filter pills collapsed by default`);
        assert.equal(singleAudit.firstItemRect?.inViewport, true, `${vp.tag} 1st memory card clipped/off-screen: ${JSON.stringify(singleAudit.firstItemRect)}`);
        assert.equal(singleAudit.detailFactRect?.inViewport, true, `${vp.tag} 1st memory fact must sit inside initial viewport: ${JSON.stringify(singleAudit.detailFactRect)}`);
        assert.equal(singleAudit.editBtnRect?.inViewport, true, `${vp.tag} edit btn must sit inside initial viewport: ${JSON.stringify(singleAudit.editBtnRect)}`);
        assert.equal(singleAudit.editBtnRect?.hitSelf, true, `${vp.tag} edit btn hitSelf`);
        assert.equal(singleAudit.deleteBtnRect?.inViewport, true, `${vp.tag} delete btn visible in first screen`);
        assert.ok(singleAudit.neverRecalledTextCount <= 1, `${vp.tag} '尚未召回' repeated ${singleAudit.neverRecalledTextCount} times`);
        assert.equal(singleAudit.highHitTextCount, 0, `${vp.tag} '高命中' must not appear while collapsed`);
        if (vp.width <= 720) {
          assert.equal(singleAudit.singleTitleCount, 1, `${vp.tag} narrow single-column must show memory title strictly ONCE`);
          assert.equal(singleAudit.singleFactCount, 1, `${vp.tag} narrow single-column must show memory fact strictly ONCE`);
          assert.equal(singleAudit.zeroUsageCount, 1, `${vp.tag} narrow single-column must show usage count strictly ONCE`);
        }
        assert.ok(singleAudit.overflowX <= 1, `${vp.tag} single overflowX=${singleAudit.overflowX}`);
        t.diagnostic(
          `${vp.tag} single: overviewH=${singleAudit.overviewSummaryRect.height}px, cardTop=${singleAudit.firstItemRect.top}, fact=[${singleAudit.detailFactRect.top}..${singleAudit.detailFactRect.bottom}/${vp.height}], editBtn=[${singleAudit.editBtnRect.top}..${singleAudit.editBtnRect.bottom}], title×${singleAudit.singleTitleCount}, fact×${singleAudit.singleFactCount}, usage×${singleAudit.zeroUsageCount}, 尚未召回×${singleAudit.neverRecalledTextCount}`,
        );
        if (shotDir) await cdp.capturePng(path.join(shotDir, `${vp.tag}-single.png`));

        // --- 3. Expanded Overview with Real Hit-Rate (#1819) & Deduplicated Single Filter Row ---
        await cdp.eval(`window.__MEM_API__.seedNodes(${JSON.stringify(multiMemories)})`);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-list-item-mem-high-1"]'))`, `${vp.tag} multi memories mounted`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-overview-toggle"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().overviewOpen === true`, `${vp.tag} overview expanded`);
        await cdp.eval(`window.__MEM_API__.scrollTopZero(); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const expandedAudit = await cdp.eval<ReturnType<any>>(`window.__MEM_API__.auditFirstScreen()`);
        assert.equal(expandedAudit.visibleHitrateHero, true, `${vp.tag} hitrate summary visible when expanded`);
        assert.match(expandedAudit.hitrateText, /整体命中率/);
        assert.match(expandedAudit.hitrateText, /80%/, `${vp.tag} real hitrate 8/10=80%`);
        assert.match(expandedAudit.hitrateText, /高效采用/);
        assert.equal(expandedAudit.visibleHighHitBtns, 1, `${vp.tag} '高命中' filter button must appear strictly ONCE`);
        assert.equal(expandedAudit.visibleNeverRecalledBtns, 1, `${vp.tag} '尚未召回' filter button must appear strictly ONCE`);
        assert.ok(expandedAudit.overflowX <= 1, `${vp.tag} expanded overflowX=${expandedAudit.overflowX}`);
        if (shotDir) await cdp.capturePng(path.join(shotDir, `${vp.tag}-expanded.png`));

        // Verify 1-click hit-efficiency filter & category filter really work
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-filter-high_hit"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 1`, `${vp.tag} high_hit filter`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-filter-never_recalled"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 1`, `${vp.tag} never_recalled filter`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-filter-all"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 2`, `${vp.tag} reset filter all`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-studio-cat-rule"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 1`, `${vp.tag} rule category filter`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-studio-cat-all"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 2`, `${vp.tag} reset category all`);

        // Collapse overview back cleanly
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-overview-toggle"]')`), true);

        // On narrow single-column viewports (320/390), clicking the 2nd memory card collapses the 1st and expands the 2nd cleanly
        if (vp.width <= 720) {
          assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-list-item-mem-never-1"]')`), true);
          await cdp.waitUntil<boolean>(
            `(document.querySelector('.amm-detail-fact')?.textContent || '').includes('整理周报时先列结论')`,
            `${vp.tag} switched to 2nd memory card`,
          );
          const switchAudit = await cdp.eval<{
            unifiedCount: number;
            firstCollapsed: boolean;
            secondExpanded: boolean;
            editReady: boolean;
            deleteReady: boolean;
          }>(`(() => {
            const c1 = document.querySelector('[data-testid="memory-list-item-mem-high-1"]');
            const c2 = document.querySelector('[data-testid="memory-list-item-mem-never-1"]');
            const edit = document.querySelector('[data-testid="memory-edit-btn"]');
            const del = document.querySelector('[data-testid="memory-delete-btn"]');
            return {
              unifiedCount: document.querySelectorAll('.amm-unified-card').length,
              firstCollapsed: Boolean(c1 && c1.classList.contains('amm-item')),
              secondExpanded: Boolean(c2 && c2.classList.contains('amm-unified-card')),
              editReady: Boolean(edit && edit.getBoundingClientRect().width > 0),
              deleteReady: Boolean(del && del.getBoundingClientRect().width > 0),
            };
          })()`);
          assert.equal(switchAudit.unifiedCount, 1, `${vp.tag} strictly 1 expanded unified card after switching`);
          assert.equal(switchAudit.firstCollapsed, true, `${vp.tag} previous card collapsed to compact row`);
          assert.equal(switchAudit.secondExpanded, true, `${vp.tag} clicked 2nd card expanded to unified card`);
          assert.equal(switchAudit.editReady, true, `${vp.tag} 2nd card edit button ready`);
          assert.equal(switchAudit.deleteReady, true, `${vp.tag} 2nd card delete button ready`);
        }

        // --- 4. Unified Single "+ 新建" In-Place Create, Inline Edit, Search, Graph & Delete ---
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-create-btn"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('#amm-fact-input'))`, `${vp.tag} inline create opened`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.setInput('#amm-fact-input', '周四下午三点前提交设计评审稿。')`), true);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.setInput('#amm-summary-input', '设计评审节奏')`), true);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-form-submit"]')`), true);
        await cdp.waitUntil<boolean>(`!document.querySelector('[data-testid="memory-form-submit"]')`, `${vp.tag} inline create dismissed`);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 3`, `${vp.tag} 3 items after create`);

        // Inline Edit
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-edit-btn"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-inline-fact-input"]'))`, `${vp.tag} inline edit opened`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.setInput('[data-testid="memory-inline-fact-input"]', '周四下午两点前提交设计评审稿。')`), true);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-inline-save-btn"]')`), true);
        await cdp.waitUntil<boolean>(`(document.querySelector('.amm-detail-fact')?.textContent || '').includes('两点前')`, `${vp.tag} inline edit persisted`);

        // Graph view & back to List
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-view-graph"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="assistant-memory-graph"]'))`, `${vp.tag} graph visible`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-view-list"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="assistant-memory-list"]'))`, `${vp.tag} list restored`);

        // Re-open inline edit on created item, then delete it -> next auto-selected memory must NOT remain stuck in inline edit mode
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-edit-btn"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-inline-editor"]'))`, `${vp.tag} inline edit re-opened before delete`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-delete-btn"]')`), true);
        await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="memory-delete-confirm"]'))`, `${vp.tag} delete confirm open`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-delete-confirm"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 2`, `${vp.tag} item deleted`);
        assert.equal(
          await cdp.eval<boolean>(`!document.querySelector('[data-testid="memory-inline-editor"]')`),
          true,
          `${vp.tag} deleting an item while inline-editing must reset inlineEditing on the next selected card`,
        );

        // Search & Clear
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.setInput('[data-testid="memory-search-input"]', '周报')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 1`, `${vp.tag} search filtered`);
        assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="memory-search-clear"]')`), true);
        await cdp.waitUntil<boolean>(`window.__MEM_API__.auditFirstScreen().itemCount === 2`, `${vp.tag} search cleared`);

        // Mobile 1-click Back preserves Assistant composer draft
        if (vp.mode === "mobile") {
          assert.equal(await cdp.eval<boolean>(`window.__MEM_API__.click('[data-testid="mobile-settings-subpane-back"]')`), true);
          await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="assistant-driver-switcher"]'))`, `${vp.tag} returned to assistant`);
          assert.equal(await cdp.eval<string>(`window.__MEM_API__.getComposerValue()`), "留住这段草稿");
        }
      }

      assert.deepEqual(cdp.pageErrors, [], `unexpected pageErrors: ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(cdp.consoleErrors, [], `unexpected consoleErrors: ${JSON.stringify(cdp.consoleErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close();
      }
    }
  });
});
