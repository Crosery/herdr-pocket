/**
 * Deterministic unit, seeded PBT, and real Headless Chrome E2E verification for T-32:
 *  1. H5 narrow-viewport (320x680 Light & 390x844 Dark) navigation from Assistant topbar
 *     "记忆" shortcut and model-picker settings button into real Settings subpanes with
 *     1-click bidirectional return and draft preservation.
 *  2. Narrow-viewport memory search input width (>= 140px) and zero tab clipping /
 *     elementFromPoint occlusion on AssistantSettings header tabs + guide button.
 *  3. Quick-task parsing & AssistantView composer capture across 1440x900 & 390x844:
 *     - bare text via "记任务" chip -> today + p1, 0 LLM calls
 *     - `/task 明天 送打印稿 P0` via "记任务" chip -> tomorrow + p0 + clean title, 0 LLM calls
 *     - `/task 明天 交评审稿 P0` via Send -> tomorrow + p0 + clean title, 0 LLM calls
 *     - `记明天任务：核对电费` via Send -> strictly 1 task (tomorrow + p1), 0 LLM calls
 *     - `/task P0` via Send & chip -> 0 tasks written, 0 LLM calls, empty-title warning toast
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
import {
  EMPTY_QUICK_TASK_TITLE_MESSAGE,
  parseQuickTaskInput,
} from "../src/lib/quickTaskCommand.ts";
import {
  addDaysToDateKey,
  formatDateKey,
  parseAssistantQuickTaskAction,
  parseAssistantQuickTaskCommand,
} from "../src/lib/taskBoardStore.ts";
import { assertProperty, makeGen, roseLeaf } from "../../../tests/_pbt.ts";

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
/** Minimum readable search box width on narrow 320/390px H5 viewports (prevents 1-char squeeze). */
const MIN_NARROW_MEMORY_SEARCH_WIDTH_PX = 140;

describe("T-32 Quick Task Parser & Store Contracts", () => {
  test("parses bare chip drafts, /task commands with date + priority, Chinese quick-add, and rejects empty titles", () => {
    const today = formatDateKey();
    const tomorrow = addDaysToDateKey(today, 1);
    const dayAfter = addDaysToDateKey(today, 2);

    const bare = parseAssistantQuickTaskAction("去图书馆拿预订书籍", { allowBareText: true });
    assert.deepEqual(bare, {
      kind: "task",
      isSlash: false,
      title: "去图书馆拿预订书籍",
      dateKey: today,
      priority: "p1",
    });

    const chipSlash = parseAssistantQuickTaskAction("/task 明天 送打印稿 P0", { allowBareText: true });
    assert.deepEqual(chipSlash, {
      kind: "task",
      isSlash: true,
      title: "送打印稿",
      dateKey: tomorrow,
      priority: "p0",
    });

    const sendSlash = parseAssistantQuickTaskAction("/task 明天 交评审稿 P0");
    assert.deepEqual(sendSlash, {
      kind: "task",
      isSlash: true,
      title: "交评审稿",
      dateKey: tomorrow,
      priority: "p0",
    });

    const zhCmd = parseAssistantQuickTaskAction("记明天任务：核对电费");
    assert.deepEqual(zhCmd, {
      kind: "task",
      isSlash: false,
      title: "核对电费",
      dateKey: tomorrow,
      priority: "p1",
    });

    const dayAfterLow = parseAssistantQuickTaskAction("/task 后天 整理报价 P2");
    assert.deepEqual(dayAfterLow, {
      kind: "task",
      isSlash: true,
      title: "整理报价",
      dateKey: dayAfter,
      priority: "p2",
    });

    const isoDate = parseQuickTaskInput("/task 2026-12-31 季度复盘 P0", {
      todayKey: "2026-12-29",
      addDays: addDaysToDateKey,
    });
    assert.deepEqual(isoDate, {
      kind: "task",
      isSlash: true,
      title: "季度复盘",
      dateKey: "2026-12-31",
      priority: "p0",
    });

    for (const emptyInput of ["/task P0", "/task 明天", "/task", "/todo P2", "记明天任务："]) {
      const res = parseAssistantQuickTaskAction(emptyInput);
      assert.equal(res.kind, "empty_title", `expected empty_title for ${JSON.stringify(emptyInput)}`);
      assert.equal(res.message, EMPTY_QUICK_TASK_TITLE_MESSAGE);
      assert.equal(parseAssistantQuickTaskCommand(emptyInput), null);
    }

    assert.deepEqual(parseAssistantQuickTaskAction("大家现在都在忙什么？"), { kind: "none" });
    assert.equal(parseAssistantQuickTaskCommand("大家现在都在忙什么？"), null);
  });

  test("seeded PBT: parsed quick tasks never leak bare priority tokens or return empty titles", () => {
    const todayKey = "2026-12-29";
    const dateTokens = [
      { raw: "", delta: 0 },
      { raw: "今天", delta: 0 },
      { raw: "明天", delta: 1 },
      { raw: "后天", delta: 2 },
    ] as const;
    const priorityTokens = [
      { raw: "", expected: "p1" },
      { raw: "P0", expected: "p0" },
      { raw: "p0", expected: "p0" },
      { raw: "P1", expected: "p1" },
      { raw: "P2", expected: "p2" },
    ] as const;
    const titles = ["送打印稿", "核对电费", "交评审稿", "整理会议纪要", "预约口腔检查"] as const;

    assertProperty(
      makeGen((rng) => roseLeaf({
        useZh: rng.bool(),
        date: dateTokens[rng.int(0, dateTokens.length - 1)]!,
        priority: priorityTokens[rng.int(0, priorityTokens.length - 1)]!,
        title: titles[rng.int(0, titles.length - 1)]!,
        priorityFirst: rng.bool(),
      })),
      ({ useZh, date, priority, title, priorityFirst }) => {
        const body = priorityFirst
          ? [priority.raw, date.raw, title].filter(Boolean).join(" ")
          : [date.raw, title, priority.raw].filter(Boolean).join(" ");
        const command = useZh
          ? `记${date.raw}任务：${[title, priority.raw].filter(Boolean).join(" ")}`
          : `/task ${body}`;
        const parsed = parseQuickTaskInput(command, { todayKey, addDays: addDaysToDateKey });
        assert.equal(parsed.kind, "task");
        assert.equal(parsed.title, title);
        assert.equal(parsed.priority, priority.expected);
        assert.equal(parsed.dateKey, addDaysToDateKey(todayKey, date.delta));
        assert.ok(!/\bP[012]\b/i.test(parsed.title));
      },
      { runs: 60, seed: 20261230 },
    );
  });
});

// ---------------------------------------------------------------------------
// Real Headless Chromium E2E Helpers
// ---------------------------------------------------------------------------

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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t32-cdp-"));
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
      deviceScaleFactor: 1,
      mobile,
    });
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
<body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__t32_harness__.tsx"></script></body>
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
import { AssistantView } from "/src/views/AssistantView.tsx";
import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { formatDateKey, addDaysToDateKey, taskBoardStore } from "/src/lib/taskBoardStore.ts";

const mockMetrics = {
  llmMessages: [] as string[],
  workspacePosts: 0,
  tasks: [] as Array<{ id: string; title: string; dateKey: string; priority: string }>,
};

const MOCK_CONFIG = {
  rev: 1,
  name: "小羊",
  firstConversation: "established",
  executionMode: "model",
  onboardingCompleted: true,
  edited: false,
  voice: {
    provider: "off",
    url: "",
    model: "gpt-realtime",
    voice: "marin",
    hasKey: false,
  },
  providers: [
    {
      id: "fixture-provider",
      label: "Fixture",
      protocol: "openai",
      baseUrl: "https://api.pocket.example.com/v1",
      key: { set: true, from: "phone" },
      from: "phone",
    },
  ],
  models: [
    {
      provider: "fixture-provider",
      model: "fixture",
    },
  ],
};

const origFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method || "GET").toUpperCase();
  if (url.includes("/v1/assistant/messages") && method === "POST") {
    mockMetrics.llmMessages.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ item: { id: "m-1", role: "user", text: "", at: Date.now() } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/assistant/config")) {
    return new Response(JSON.stringify(MOCK_CONFIG), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/assistant/memories")) {
    return new Response(JSON.stringify({ nodes: [], links: [], total: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/assistant/memory-stats")) {
    return new Response(JSON.stringify({ total: 0, active: 0, recalled: 0, useful: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/v1/assistant/workspace")) {
    if (method === "POST") {
      mockMetrics.workspacePosts += 1;
      try {
        const body = JSON.parse(String(init?.body ?? "{}")) as { tasks?: Array<{ id: string; title: string; dateKey: string; priority: string }> };
        if (Array.isArray(body.tasks)) mockMetrics.tasks = body.tasks;
      } catch {
        // ignore parse errors
      }
    }
    return new Response(JSON.stringify({ ok: true, rev: mockMetrics.workspacePosts + 1, tasks: mockMetrics.tasks }), {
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

// Seed local stores before first render so MobileAppShell / AssistantView render with zero network failure.
settingsStore.set((prev) => ({
  ...prev,
  server: window.location.origin,
  token: "t32-test-token",
  deviceId: "device-t32-test",
  mobileUiV3: false,
  theme: "light",
  textScale: 1,
}));
liveStore.set((prev) => ({
  ...prev,
  link: "online",
  devices: {},
  agents: {},
}));
assistantStore.set((prev) => ({
  ...prev,
  loaded: true,
  items: [],
  model: "fixture-provider/fixture",
}));
assistantConfigStore.set((prev) => ({
  ...prev,
  loaded: true,
  config: MOCK_CONFIG as never,
}));
taskBoardStore.resetForTest({ tasks: [], feeds: [] });

type HarnessMode = "mobile" | "desktop";
let setHarnessStateGlobal: ((patch: { mode?: HarnessMode; tab?: MobileTabId; theme?: "light" | "dark" }) => void) | null = null;

function HarnessApp() {
  const [mode, setMode] = useState<HarnessMode>("mobile");
  const [tab, setTab] = useState<MobileTabId>("assistant");
  const [selectedAgentKey, setSelectedAgentKey] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    settingsStore.set((prev) => ({ ...prev, theme }));
  }, [theme]);

  useEffect(() => {
    setHarnessStateGlobal = (patch) => {
      if (patch.mode !== undefined) setMode(patch.mode);
      if (patch.tab !== undefined) setTab(patch.tab);
      if (patch.theme !== undefined) setTheme(patch.theme);
    };
    (window as unknown as { __T32_READY__?: boolean }).__T32_READY__ = true;
  }, []);

  return (
    <ToastProvider>
      <div style={{ height: "100vh", width: "100vw", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {mode === "mobile" ? (
          <MobileAppShell
            tab={tab}
            onTab={setTab}
            selectedAgentKey={selectedAgentKey}
            onSelectAgent={setSelectedAgentKey}
            workbenchAgent={null}
            onOpenWorkbench={() => undefined}
            onPairPhone={() => undefined}
            onConnectRelay={() => undefined}
            banner={null}
            overlays={null}
            fontSize="14px"
          />
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            <AssistantView onOpenAgent={() => undefined} />
          </div>
        )}
      </div>
    </ToastProvider>
  );
}

(window as unknown as Record<string, unknown>).__T32_API__ = {
  setMode(mode: HarnessMode, theme: "light" | "dark") {
    setHarnessStateGlobal?.({ mode, tab: "assistant", theme });
  },
  resetTasksAndCalls() {
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    mockMetrics.llmMessages = [];
    mockMetrics.workspacePosts = 0;
    mockMetrics.tasks = [];
  },
  setComposerValue(value: string) {
    const el = document.querySelector<HTMLTextAreaElement>("textarea");
    if (!el) return false;
    el.focus();
    const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    proto?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === value;
  },
  getComposerValue() {
    return document.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
  },
  clickSelector(selector: string) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return false;
    el.click();
    return true;
  },
  clickButtonByText(text: string) {
    const btns = Array.from(document.querySelectorAll<HTMLElement>("button"));
    const match = btns.find((b) => b.offsetWidth > 0 && b.innerText.trim().includes(text));
    if (!match) return false;
    match.click();
    return true;
  },
  auditSettingsHeaderAndSearch() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const search = document.querySelector<HTMLInputElement>('[data-testid="memory-search-input"]');
    const searchRect = search ? search.getBoundingClientRect() : null;
    const headerControls = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.pso-mobile-config-head .pso-mobile-config-tabs button, [data-testid="mobile-assistant-guide-btn"]',
      ),
    ).filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0);
    const clips: Array<{ label: string; left: number; right: number; top: number; bottom: number }> = [];
    const occlusions: Array<{ label: string; hit: string }> = [];
    for (const el of headerControls) {
      const r = el.getBoundingClientRect();
      const label = (el.dataset.testid || el.innerText || "").trim();
      if (r.left < -0.5 || r.right > vw + 0.5 || r.top < -0.5 || r.bottom > vh + 0.5) {
        clips.push({ label, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) });
      }
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit))) {
        occlusions.push({ label, hit: hit ? (hit.getAttribute("data-testid") || hit.textContent?.trim().slice(0, 30) || hit.tagName) : "null" });
      }
    }
    const activeTab = document.querySelector<HTMLElement>('.pso-mobile-config-head .pso-mobile-config-tabs button[aria-selected="true"]');
    return {
      vw,
      vh,
      memoryPaneVisible: Boolean(document.querySelector('[data-testid="assistant-memory-pane"]')),
      settingsRootVisible: Boolean(document.querySelector('[data-testid="mobile-assistant-config-root"]')),
      activeTabText: activeTab?.innerText?.trim() ?? "",
      searchWidth: searchRect ? Math.round(searchRect.width) : 0,
      searchLeft: searchRect ? Math.round(searchRect.left) : -1,
      searchRight: searchRect ? Math.round(searchRect.right) : -1,
      controlCount: headerControls.length,
      clips,
      occlusions,
    };
  },
  getTaskState() {
    const today = formatDateKey();
    const tomorrow = addDaysToDateKey(today, 1);
    return {
      today,
      tomorrow,
      tasks: taskBoardStore.get().tasks.map((t) => ({
        title: t.title,
        dateKey: t.dateKey,
        priority: t.priority,
      })),
      llmCount: mockMetrics.llmMessages.length,
      toastText: document.body.innerText,
    };
  },
};

const rootEl = document.getElementById("root")!;
const win = window as unknown as { __T32_ROOT__?: ReturnType<typeof createRoot> };
(win.__T32_ROOT__ ??= createRoot(rootEl)).render(<HarnessApp />);
`;

describe("Real Headless Chrome E2E: H5 Memory/Model Settings Nav & Quick Tasks (320 / 390 / 1440)", () => {
  test("verifies H5 320/390 topbar memory + picker settings + narrow search width + zero tab clipping, and 1440/390 quick tasks", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available");
      return;
    }

    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: SimpleCdp | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        logLevel: "error",
        server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
        plugins: [
          {
            name: "t32-h5-memory-and-quick-task-harness",
            resolveId(id) {
              if (id === "/__t32_harness__.tsx") return id;
              return null;
            },
            load(id) {
              if (id === "/__t32_harness__.tsx") return VIRTUAL_HARNESS_TSX;
              return null;
            },
            configureServer(srv) {
              srv.middlewares.use(async (req, res, next) => {
                if (req.url === "/__t32_harness__.html") {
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
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/__t32_harness__.html` });
      await cdp.waitUntil<boolean>("window.__T32_READY__ === true", "T32 harness boot", HARNESS_BOOT_TIMEOUT_MS);

      // ---------------------------------------------------------------------
      // Part A: H5 Narrow Viewports (320x680 Light & 390x844 Dark)
      // ---------------------------------------------------------------------
      for (const vp of [
        { width: 320, height: 680, theme: "light" as const },
        { width: 390, height: 844, theme: "dark" as const },
      ]) {
        await cdp.setViewport(vp.width, vp.height, true);
        await cdp.eval(`window.__T32_API__.setMode("mobile", ${JSON.stringify(vp.theme)})`);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="assistant-memory-shortcut"]'))`,
          `assistant topbar visible (${vp.width} ${vp.theme})`,
        );

        // Preserve composer draft across topbar Memory jump & 1-click Back return
        const draft = "暂停一下，留着这一句。";
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue(${JSON.stringify(draft)})`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-memory-shortcut"]')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="phone-memo-list-more"]') || document.querySelector('[data-testid="memory-search-input"]'))`,
          `standalone memo or memory pane opened via topbar (${vp.width} ${vp.theme})`,
        );
        if (await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="phone-memo-list-more"]'))`)) {
          assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="phone-memo-list-more"]')`), true);
          await cdp.waitUntil<boolean>(`Boolean(document.querySelector('[data-testid="phone-memo-open-mesh-list"]'))`, `memo mesh link (${vp.width} ${vp.theme})`);
          assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="phone-memo-open-mesh-list"]')`), true);
        }
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="memory-search-input"]'))`,
          `memory pane opened via topbar (${vp.width} ${vp.theme})`,
        );

        const memAudit = await cdp.eval<{
          vw: number;
          memoryPaneVisible: boolean;
          activeTabText: string;
          searchWidth: number;
          searchLeft: number;
          searchRight: number;
          controlCount: number;
          clips: unknown[];
          occlusions: unknown[];
        }>(`window.__T32_API__.auditSettingsHeaderAndSearch()`);

        assert.equal(memAudit.memoryPaneVisible, true);
        assert.equal(memAudit.activeTabText, "记忆");
        t.diagnostic(
          `H5 ${vp.width}x${vp.height} ${vp.theme}: memory-search-input width=${memAudit.searchWidth}px [${memAudit.searchLeft}..${memAudit.searchRight}], controls=${memAudit.controlCount}, clips=${memAudit.clips.length}, occlusions=${memAudit.occlusions.length}`,
        );
        assert.ok(
          memAudit.searchWidth >= MIN_NARROW_MEMORY_SEARCH_WIDTH_PX,
          `${vp.width}px memory search width ${memAudit.searchWidth}px must be >= ${MIN_NARROW_MEMORY_SEARCH_WIDTH_PX}px`,
        );
        assert.ok(memAudit.searchLeft >= 0 && memAudit.searchRight <= memAudit.vw, `${vp.width}px search input clipped horizontally`);
        assert.ok(memAudit.controlCount >= 5, `expected 4 assistant tabs + guide button, got ${memAudit.controlCount}`);
        assert.deepEqual(memAudit.clips, [], `${vp.width}px memory settings header clipped: ${JSON.stringify(memAudit.clips)}`);
        assert.deepEqual(memAudit.occlusions, [], `${vp.width}px memory settings header occluded: ${JSON.stringify(memAudit.occlusions)}`);

        // Return 1-click back to Assistant & verify draft survived (dismissing resumed memo modal if reopened)
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="mobile-settings-subpane-back"]')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="assistant-driver-switcher"]'))`,
          `returned to assistant (${vp.width} ${vp.theme})`,
        );
        await cdp.eval(`(() => {
          const memoModal = document.querySelector('[data-testid="mobile-web-standalone-memo-modal"]');
          if (memoModal) {
            const closeBtn = memoModal.closest('[role="dialog"]')?.querySelector('button[aria-label="关闭"], .pk-modal-close');
            if (closeBtn instanceof HTMLElement) closeBtn.click();
          }
        })()`);
        await cdp.waitUntil<boolean>(
          `!document.querySelector('[data-testid="mobile-web-standalone-memo-modal"]')`,
          `memo modal closed (${vp.width} ${vp.theme})`,
        );
        assert.equal(await cdp.eval<string>(`window.__T32_API__.getComposerValue()`), draft);

        // Open model picker -> click settings gear -> real models settings opens cleanly
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-driver-switcher"]')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('.v3-ump-settings-btn'))`,
          `model picker settings button visible (${vp.width} ${vp.theme})`,
        );
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('.v3-ump-settings-btn')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="mobile-assistant-config-root"]'))`,
          `settings opened from model picker (${vp.width} ${vp.theme})`,
        );

        const cfgAudit = await cdp.eval<{
          settingsRootVisible: boolean;
          activeTabText: string;
          clips: unknown[];
          occlusions: unknown[];
        }>(`window.__T32_API__.auditSettingsHeaderAndSearch()`);
        assert.equal(cfgAudit.settingsRootVisible, true);
        assert.equal(cfgAudit.activeTabText, "服务商与模型");
        assert.deepEqual(cfgAudit.clips, [], `${vp.width}px config settings header clipped: ${JSON.stringify(cfgAudit.clips)}`);
        assert.deepEqual(cfgAudit.occlusions, [], `${vp.width}px config settings header occluded: ${JSON.stringify(cfgAudit.occlusions)}`);

        // 1-click back -> tap bottom Settings tab -> Settings root opens cleanly (no stale deep link)
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="mobile-settings-subpane-back"]')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-tour="mp-tab-settings"]'))`,
          `bottom tabbar visible after back (${vp.width} ${vp.theme})`,
        );
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-tour="mp-tab-settings"]')`), true);
        await cdp.waitUntil<boolean>(
          `document.body.innerText.includes('让小羊更合你心意')`,
          `settings root opened cleanly without stale deep link (${vp.width} ${vp.theme})`,
        );

        // Manual Settings -> 小羊助理 -> 记忆 path also has wide search input & zero clipping
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickButtonByText('小羊助理')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="mobile-assistant-config-root"]'))`,
          `manual assistant settings opened (${vp.width} ${vp.theme})`,
        );
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickButtonByText('记忆')`), true);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="memory-search-input"]'))`,
          `manual memory tab opened (${vp.width} ${vp.theme})`,
        );
        const manualMemAudit = await cdp.eval<{
          searchWidth: number;
          clips: unknown[];
          occlusions: unknown[];
        }>(`window.__T32_API__.auditSettingsHeaderAndSearch()`);
        assert.ok(manualMemAudit.searchWidth >= MIN_NARROW_MEMORY_SEARCH_WIDTH_PX);
        assert.deepEqual(manualMemAudit.clips, []);
        assert.deepEqual(manualMemAudit.occlusions, []);
      }

      // ---------------------------------------------------------------------
      // Part B: Quick Tasks Matrix at Desktop 1440x900 Light & Mobile 390x844 Dark
      // ---------------------------------------------------------------------
      for (const run of [
        { mode: "desktop" as const, width: 1440, height: 900, mobile: false, theme: "light" as const },
        { mode: "mobile" as const, width: 390, height: 844, mobile: true, theme: "dark" as const },
      ]) {
        await cdp.setViewport(run.width, run.height, run.mobile);
        await cdp.eval(`window.__T32_API__.setMode(${JSON.stringify(run.mode)}, ${JSON.stringify(run.theme)})`);
        await cdp.eval(`window.__T32_API__.resetTasksAndCalls()`);
        await cdp.waitUntil<boolean>(
          `Boolean(document.querySelector('[data-testid="assistant-quick-task-btn"]'))`,
          `quick task button ready (${run.mode} ${run.width})`,
        );

        // 1. Bare text via "记任务" chip -> today + p1, 0 LLM
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue("去图书馆拿预订书籍")`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-quick-task-btn"]')`), true);
        await cdp.waitUntil<boolean>(`window.__T32_API__.getTaskState().tasks.length === 1`, `today chip saved (${run.mode})`);

        // 2. `/task 明天 送打印稿 P0` via "记任务" chip -> tomorrow + p0 + "送打印稿", 0 LLM
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue("/task 明天 送打印稿 P0")`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-quick-task-btn"]')`), true);
        await cdp.waitUntil<boolean>(`window.__T32_API__.getTaskState().tasks.length === 2`, `slash chip saved (${run.mode})`);

        // 3. `/task 明天 交评审稿 P0` via Send -> tomorrow + p0 + "交评审稿", 0 LLM
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue("/task 明天 交评审稿 P0")`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-send-btn"]')`), true);
        await cdp.waitUntil<boolean>(`window.__T32_API__.getTaskState().tasks.length === 3`, `slash send saved (${run.mode})`);

        // 4. `记明天任务：核对电费` via Send -> strictly 1 task (tomorrow + p1), 0 LLM
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue("记明天任务：核对电费")`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-send-btn"]')`), true);
        await cdp.waitUntil<boolean>(`window.__T32_API__.getTaskState().tasks.length === 4`, `zh send saved (${run.mode})`);

        // 5. `/task P0` (empty title) via Send AND chip -> 0 tasks written, 0 LLM, warning toast
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.setComposerValue("/task P0")`), true);
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-send-btn"]')`), true);
        await cdp.waitUntil<boolean>(
          `window.__T32_API__.getTaskState().toastText.includes("请输入任务内容")`,
          `empty title toast shown (${run.mode})`,
        );
        assert.equal(await cdp.eval<boolean>(`window.__T32_API__.clickSelector('[data-testid="assistant-quick-task-btn"]')`), true);

        const state = await cdp.eval<{
          today: string;
          tomorrow: string;
          tasks: Array<{ title: string; dateKey: string; priority: string }>;
          llmCount: number;
        }>(`window.__T32_API__.getTaskState()`);

        assert.equal(state.llmCount, 0, `${run.mode}: quick tasks must NEVER forward to LLM`);
        assert.equal(state.tasks.length, 4, `${run.mode}: expected strictly 4 tasks (no duplicate, no empty title)`);

        const byTitle = new Map(state.tasks.map((task) => [task.title, task]));
        assert.deepEqual(byTitle.get("去图书馆拿预订书籍"), { title: "去图书馆拿预订书籍", dateKey: state.today, priority: "p1" });
        assert.deepEqual(byTitle.get("送打印稿"), { title: "送打印稿", dateKey: state.tomorrow, priority: "p0" });
        assert.deepEqual(byTitle.get("交评审稿"), { title: "交评审稿", dateKey: state.tomorrow, priority: "p0" });
        assert.deepEqual(byTitle.get("核对电费"), { title: "核对电费", dateKey: state.tomorrow, priority: "p1" });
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
