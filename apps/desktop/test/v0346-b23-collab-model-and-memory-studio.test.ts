/**
 * Permanent regression & real-browser acceptance suite for:
 * - T-052: CollabBotModelControls reusing AssistantUnifiedModelPopover (with 1-click Follow Main, host picker,
 *          quota badges, click-to-apply) + EffortSliderControl popover
 * - T-053: Main AssistantSettings 4-tab streamlining (removing standalone "提示词" tab + legacy deep-link
 *          redirect + lightweight style card) & upgraded Memory Studio (quick-add, semantic categories,
 *          inline edit, duplicate detection & merge, privacy transparency)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import ts from "typescript";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  botModelToChat,
  collabBotHeader,
  type AcpHarnessInfoView,
  type AgentQuotaBar,
  type AssistantConfigView,
  type AssistantMemoryNode,
  type Device,
} from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover.tsx");
const {
  CollabBotModelControls,
  buildCollabHarnessQuotaBadges,
  normalizeBotThinkingEffort,
  resolveCollabAcpHostId,
} = await import("../src/components/CollabBotModelControls.tsx");
const { MobileAssistantConfigPanel } = await import("../src/components/AssistantPhoneConfigSubPages.tsx");
const { AssistantMemoryPane } = await import("../src/views/settings/AssistantMemoryPane.tsx");
const {
  classifyMemoryStudioBucket,
  detectDuplicateMemoryClusters,
  inferQuickMemoryCategory,
} = await import("../src/views/settings/AssistantMemoryStudio.tsx");
const {
  assistantConfigStore,
  assistantMemoryStore,
  clearAssistantMemorySearch,
  loadAssistantMemories,
} = await import("../src/lib/assistant.ts");
const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");

const SAMPLE_DEVICES: Record<string, Device> = {
  "dev-mac": { id: "dev-mac", kind: "host", name: "主力 Mac", online: true, createdAt: 1, lastSeenAt: 1 },
  "dev-win": { id: "dev-win", kind: "host", name: "工作站 Win", online: true, createdAt: 1, lastSeenAt: 1 },
  "dev-off": { id: "dev-off", kind: "host", name: "离线笔记本", online: false, createdAt: 1, lastSeenAt: 1 },
};

const SAMPLE_CFG: AssistantConfigView = {
  rev: 3,
  name: "小羊",
  providers: [{ id: "gw", label: "主网关", protocol: "openai", baseUrl: "https://pocket.example.com/v1", key: { set: true, hint: "1234", from: "server" }, from: "server" }],
  models: [
    { provider: "gw", model: "gpt-5.4", effort: "high" },
    { provider: "gw", model: "gpt-5.4-mini", effort: "medium" },
  ],
  voice: { provider: null, key: { set: false, from: null }, from: "server" },
  executionMode: "acp",
  autoFailover: true,
  acp: { harness: "claude", model: "claude-sonnet-4-6", deviceId: "dev-mac", effort: "high", fallbackToModel: true, permissionMode: "auto", fallbacks: [] },
  subAssistant: { enabled: true, model: null, autoMemory: true, autoCalendar: true, autoWake: true },
  edited: true,
  warnings: [],
};

const SAMPLE_HARNESSES: AcpHarnessInfoView[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    args: ["acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    supportsEffort: true,
    models: [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", thinkingLevels: ["low", "medium", "high", "xhigh"] },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex",
    args: ["acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    supportsEffort: true,
    models: [
      { id: "gpt-5.4", label: "GPT-5.4", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
    ],
  },
];

function makeMemoryNode(overrides: Partial<AssistantMemoryNode> & { id: string }): AssistantMemoryNode {
  const now = 1_760_000_000_000;
  return {
    fact: "默认记忆内容",
    summary: "默认记忆标题",
    category: "偏好",
    tags: [],
    temporalKind: "stable_preference",
    authority: "owner",
    validity: "current",
    confidence: 0.9,
    sourceCount: 1,
    attention: 0.8,
    tier: "hot",
    pinned: false,
    version: 1,
    recallCount: 2,
    usefulCount: 1,
    createdAt: now - 10_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

describe("T-052: CollabBotModelControls unified popover parity & helper invariants", () => {
  test("pure helpers normalize effort, resolve preferred online host, and build quota badges cleanly", () => {
    assert.equal(normalizeBotThinkingEffort(undefined), "default");
    assert.equal(normalizeBotThinkingEffort(""), "default");
    assert.equal(normalizeBotThinkingEffort("high"), "high");
    assert.equal(normalizeBotThinkingEffort("max"), "xhigh");
    assert.equal(normalizeBotThinkingEffort("persistent"), "xhigh");
    assert.equal(normalizeBotThinkingEffort("off"), "low");

    const follow = botModelToChat({ executionMode: "follow_main" });
    assert.equal(resolveCollabAcpHostId(follow, SAMPLE_CFG, SAMPLE_DEVICES), "dev-mac");

    const pinnedWin = botModelToChat({ executionMode: "acp", acpDeviceId: "dev-win", acpHarness: "claude", acpModel: "claude-sonnet-4-6" });
    assert.equal(resolveCollabAcpHostId(pinnedWin, SAMPLE_CFG, SAMPLE_DEVICES), "dev-win");

    const pinnedOffline = botModelToChat({ executionMode: "acp", acpDeviceId: "dev-off", acpHarness: "claude", acpModel: "claude-sonnet-4-6" });
    assert.equal(resolveCollabAcpHostId(pinnedOffline, SAMPLE_CFG, SAMPLE_DEVICES), "dev-mac");

    const quotas: AgentQuotaBar[] = [
      { provider: "anthropic", source: "claude", label: "Claude 5h", usedPct: 22 },
      { provider: "anthropic", source: "claude", label: "Claude 7d", usedPct: 38 },
      { provider: "openai", source: "codex", label: "Codex 5h", usedPct: 82 },
      { provider: "google", source: "gemini", label: "Gemini 1d", usedPct: 95 },
    ];
    const badges = buildCollabHarnessQuotaBadges(quotas);
    assert.deepEqual(badges.claude, { label: "余 62%", tone: "ok" });
    assert.deepEqual(badges.codex, { label: "余 18%", tone: "warn" });
    assert.deepEqual(badges.gemini, { label: "余 5%", tone: "danger" });
  });

  test("AssistantUnifiedModelPopover supports followMainActive, selectedHttpModel, topSlot, and quota badges without regressing main mode", () => {
    const followHtml = render(
      h(AssistantUnifiedModelPopover, {
        cfg: SAMPLE_CFG,
        harnesses: SAMPLE_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        followMainActive: true,
        harnessQuotaBadges: { claude: { label: "余 62%", tone: "ok" } },
        topSlot: h("div", { "data-testid": "custom-follow-slot" }, "跟随主助理（当前：Claude Sonnet 4.6）"),
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
        testId: "collab-ump-test",
      }),
    );
    assert.match(followHtml, /data-testid="collab-ump-test"/);
    assert.match(followHtml, /data-testid="custom-follow-slot"/);
    assert.match(followHtml, /data-testid="ump-quota-badge-claude"[^>]*>余 62%</);
    assert.doesNotMatch(followHtml, /class="v3-ump-row is-current"/, "followMainActive must not highlight any individual model row");

    const cloudHtml = render(
      h(AssistantUnifiedModelPopover, {
        cfg: SAMPLE_CFG,
        harnesses: SAMPLE_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        selectedHttpModel: { provider: "gw", model: "gpt-5.4-mini", effort: "medium" },
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.match(cloudHtml, /aria-selected="true" class="v3-ump-row is-current"[^>]*>[\s\S]*?GPT-5\.4 Mini/);
    assert.doesNotMatch(cloudHtml, /aria-selected="true" class="v3-ump-row is-current"[^>]*>[\s\S]*?title="gpt-5\.4"/);
  });

  test("CollabBotModelControls renders unified trigger & clean token-only CSS with zero legacy 4-box modal artifacts", () => {
    const prevCfg = assistantConfigStore.get();
    const prevLive = liveStore.get();
    try {
      assistantConfigStore.set({ ...prevCfg, config: SAMPLE_CFG, loaded: true });
      liveStore.set({ ...prevLive, devices: SAMPLE_DEVICES });
      const followModel = botModelToChat({ executionMode: "follow_main", thinkingEffort: "high", enabled: true });
      const header = collabBotHeader({
        bot: { projectId: "reviewer", name: "复核员", ...followModel },
        chatModel: followModel,
        profile: { revision: "rev-1", soul: "", memory: "", notes: "", routines: [] },
      });
      const html = render(h(ToastProvider, null, h(CollabBotModelControls, { settings: header, save: async () => {}, disabled: false })));
      assert.match(html, /data-testid="collab-model-trigger"/);
      assert.match(html, /data-testid="collab-effort-trigger"/);
      assert.match(html, /跟随主助理 · Claude Sonnet 4\.6/);
      assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
    } finally {
      assistantConfigStore.set(prevCfg);
      liveStore.set(prevLive);
    }

    const collabCss = fs.readFileSync(path.resolve(DESKTOP_ROOT, "src/styles/collab-model-popover.css"), "utf8");
    const memoryCss = fs.readFileSync(path.resolve(DESKTOP_ROOT, "src/styles/assistant-memory-studio.css"), "utf8");
    for (const css of [collabCss, memoryCss]) {
      assert.doesNotMatch(css, /#(?:fff(?:fff)?|000(?:000)?)\b/i);
      assert.doesNotMatch(css, /:has\(/);
      assert.doesNotMatch(css, /\p{Extended_Pictographic}/u);
    }
  });
});

describe("T-053: Main AssistantSettings 4-tab topbar, style card, and upgraded Memory Studio", () => {
  test("full AssistantSettings renders 4 topbar tabs without standalone 提示词 and routes legacy tab=prompts to voice + expanded style card", () => {
    const prevCfg = assistantConfigStore.get();
    try {
      assistantConfigStore.set({
        config: SAMPLE_CFG,
        prompts: mockApi.prompts(),
        loaded: true,
        loading: false,
      });

      const voiceHtml = render(
        h(ToastProvider, null, h(MobileAssistantConfigPanel, { subTab: "voice", onSubTab: () => {} })),
      );
      const tabLabels = [...voiceHtml.matchAll(/<button\b[^>]*role="tab"[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]);
      assert.deepEqual(tabLabels, ["回复方式", "服务商与模型", "名字与语音", "记忆"]);
      assert.match(voiceHtml, /data-testid="assistant-style-instructions-section"/);
      assert.match(voiceHtml, /aria-expanded="false"[^>]*data-testid="assistant-style-toggle-btn"/);
      assert.doesNotMatch(voiceHtml, /提示词工作台/);

      // Legacy deep link subTab="prompts" must land cleanly on voice with style editor expanded
      const legacyHtml = render(
        h(ToastProvider, null, h(MobileAssistantConfigPanel, { subTab: "prompts", onSubTab: () => {} })),
      );
      assert.match(legacyHtml, /role="tab"[^>]*aria-selected="true"[^>]*>名字与语音<\/button>/);
      assert.match(legacyHtml, /data-testid="assistant-style-instructions-body"/);
      assert.match(legacyHtml, /data-testid="assistant-style-instruction-input"/);
    } finally {
      assistantConfigStore.set(prevCfg);
    }
  });

  test("Memory Studio classifies semantic buckets, infers quick-add categories, and detects near-duplicate clusters without false positives", async () => {
    mockApi.resetAssistantMemories();
    settingsStore.set({ server: DEMO_URL });
    clearAssistantMemorySearch();
    const res = await loadAssistantMemories();
    assert.ok(res);

    // Zero false positives on distinct demo dataset
    assert.equal(detectDuplicateMemoryClusters(res.nodes).length, 0);

    // Semantic bucket mapping
    assert.equal(classifyMemoryStudioBucket(makeMemoryNode({ id: "b1", category: "偏好", fact: "下午三点后不喝咖啡" })), "preference");
    assert.equal(classifyMemoryStudioBucket(makeMemoryNode({ id: "b2", category: "规则", temporalKind: "commitment", fact: "发版前必须跑完整回归测试" })), "rule");
    assert.equal(classifyMemoryStudioBucket(makeMemoryNode({ id: "b3", category: "项目", fact: "桌面端位于 apps/desktop 目录" })), "project");
    assert.equal(classifyMemoryStudioBucket(makeMemoryNode({ id: "b4", category: "待办", temporalKind: "episodic", fact: "周五下午同步进展" })), "experience");

    assert.equal(inferQuickMemoryCategory("正式发版前必须经过人工确认").bucket, "rule");
    assert.equal(inferQuickMemoryCategory("桌面端和移动端共用 protocol 仓库").bucket, "project");
    assert.equal(inferQuickMemoryCategory("每周五下午五点提醒我发周报").bucket, "experience");
    assert.equal(inferQuickMemoryCategory("喜欢深色主题和简洁排版").bucket, "preference");

    // Duplicate detection picks pinned/owner node deterministically and ignores historical nodes
    const dupA = makeMemoryNode({ id: "dup-a", pinned: true, authority: "owner", summary: "下午三点后不喝咖啡", fact: "下午三点以后不喝咖啡，改喝温白开水。", usefulCount: 5 });
    const dupB = makeMemoryNode({ id: "dup-b", pinned: false, authority: "owner", summary: "下午三点后不喝咖啡", fact: "下午三点以后不喝咖啡改喝温白开水", usefulCount: 0 });
    const hist = makeMemoryNode({ id: "dup-hist", validity: "historical", fact: "下午三点以后不喝咖啡，改喝温白开水。" });
    const forward = detectDuplicateMemoryClusters([dupA, dupB, hist]);
    const reversed = detectDuplicateMemoryClusters([hist, dupB, dupA]);
    assert.equal(forward.length, 1);
    assert.equal(forward[0]!.primary.id, "dup-a");
    assert.deepEqual(forward[0]!.duplicates.map((d) => d.id), ["dup-b"]);
    assert.equal(reversed.length, 1);
    assert.equal(reversed[0]!.primary.id, "dup-a");

    // Full Memory Studio SSR includes unified create button, compact overview disclosure with semantic categories, auto-memory status, duplicate banner, and privacy notice
    const prevMem = assistantMemoryStore.get();
    try {
      assistantMemoryStore.set({ ...prevMem, nodes: [...res.nodes, dupA, dupB] });
      const html = render(h(ToastProvider, null, h(AssistantMemoryPane)));
      for (const id of [
        "memory-create-btn",
        "memory-overview-disclosure",
        "memory-overview-toggle",
        "memory-studio-category-bar",
        "memory-studio-cat-all",
        "memory-studio-cat-preference",
        "memory-studio-cat-rule",
        "memory-studio-cat-project",
        "memory-studio-cat-experience",
        "memory-auto-status-pill",
        "memory-dedup-banner",
        "memory-dedup-merge-btn",
        "memory-privacy-notice",
      ]) {
        assert.ok(html.includes(`data-testid="${id}"`), `expected testid ${id}`);
      }
    } finally {
      assistantMemoryStore.set(prevMem);
    }
  });
});

// ── Real Headless Chrome E2E Acceptance ───────────────────────────────────

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_RETRY_COUNT = 15;
const RM_RETRY_DELAY_MS = 100;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to bind ephemeral port")));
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
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")]) {
    if (!root || !fs.existsSync(root)) continue;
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
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

class SimpleCdp {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data)) as { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b23-cdp-"));
    const isShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
        "--no-default-browser-check", "--mute-audio", "--disable-background-networking",
        "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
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
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        wsUrl = (list.find((x) => x.type === "page") ?? list[0])?.webSocketDebuggerUrl;
      } catch { /* retry */ }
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
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

describe("Real Headless Chrome E2E: Collab unified popover + AssistantSettings 4-tab + Memory Studio", () => {
  test("verifies live interactions across Light & Dark themes with zero clipping, occlusion, overflow, or errors", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome binary not available");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-b23-"));
    const virtualUrl = "/__b23_harness__.tsx";
    const resolvedId = path.join(DESKTOP_ROOT, "__b23_harness__.tsx");
    const harnessCode = `
      import React, { StrictMode, useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/chat-tools.css";
      import "/src/styles/assistant-call.css";
      import "/src/styles/collab-bot-stage.css";
      import "/src/styles/collab-model-popover.css";
      import "/src/styles/models.css";
      import "/src/styles/assistant-memory.css";
      import "/src/styles/assistant-memory-studio.css";
      import { botModelToChat, collabBotHeader } from "@herdr-pocket/protocol";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { CollabBotModelControls } from "/src/components/CollabBotModelControls.tsx";
      import { MobileAssistantConfigPanel } from "/src/components/AssistantPhoneConfigSubPages.tsx";
      import type { AssistantConfigDeepLink } from "/src/lib/phoneNavigation.ts";
      import { assistantConfigStore, assistantMemoryStore, clearAssistantMemorySearch, loadAssistantConfig, loadAssistantMemories } from "/src/lib/assistant.ts";
      import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
      import { liveStore, settingsStore } from "/src/lib/store.ts";

      function Harness() {
        const [ready, setReady] = useState(false);
        const [tab, setTab] = useState<AssistantConfigDeepLink>("voice");
        const [botModel, setBotModel] = useState(() => botModelToChat({ executionMode: "follow_main", thinkingEffort: "default", enabled: true }));
        const [rev, setRev] = useState(1);

        useEffect(() => {
          settingsStore.set({ server: DEMO_URL });
          mockApi.resetAssistantMemories();
          clearAssistantMemorySearch();
          liveStore.set((prev) => ({
            ...prev,
            devices: {
              "dev-mac": { id: "dev-mac", kind: "host", name: "主力 Mac", online: true, createdAt: 1, lastSeenAt: 1 },
              "dev-win": { id: "dev-win", kind: "host", name: "工作站 Win", online: true, createdAt: 1, lastSeenAt: 1 },
            },
          }));
          void Promise.all([loadAssistantConfig(), loadAssistantMemories()]).then(() => setReady(true));
        }, []);

        useEffect(() => {
          const w = window as unknown as Record<string, unknown>;
          w.__setTheme = (theme: "light" | "dark") => {
            document.documentElement.setAttribute("data-theme", theme);
            document.documentElement.style.colorScheme = theme;
          };
          w.__setTab = (next: AssistantConfigDeepLink) => setTab(next);
          w.__getBotModel = () => botModel;
          w.__injectDupMemory = () => {
            const cur = assistantMemoryStore.get();
            const base = cur.nodes[0];
            if (!base) return;
            assistantMemoryStore.set({
              ...cur,
              nodes: [
                ...cur.nodes,
                {
                  ...base,
                  id: "mem-dup-test",
                  pinned: false,
                  authority: base.authority,
                  usefulCount: 0,
                  recallCount: 0,
                  fact: base.fact,
                },
              ],
            });
          };
        }, [botModel]);

        if (!ready) return <div data-testid="b23-loading">loading</div>;

        const header = collabBotHeader({
          bot: { projectId: "reviewer", name: "复核员", ...botModel },
          chatModel: botModel,
          profile: { revision: "r-" + rev, soul: "", memory: "", notes: "", routines: [] },
        });

        return (
          <ToastProvider>
            <div style={{ padding: 20, background: "var(--page)", color: "var(--ink)", minHeight: "100vh", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 20 }}>
              <section className="assistant-pane-root" data-conversation="direct" style={{ maxWidth: 820, width: "100%", marginInline: "auto" }}>
                <div className="composer-card" style={{ padding: 12, borderRadius: 16, border: "1px solid var(--divider)", background: "var(--surface)" }}>
                  <div className="composer-tools" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <CollabBotModelControls
                      settings={header}
                      disabled={false}
                      save={async (patch) => {
                        setBotModel((prev) => botModelToChat({ ...prev, ...patch }));
                        setRev((n) => n + 1);
                      }}
                    />
                  </div>
                </div>
              </section>
              <section style={{ maxWidth: 860, width: "100%", marginInline: "auto" }}>
                <MobileAssistantConfigPanel subTab={tab} onSubTab={setTab} />
              </section>
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<StrictMode><Harness /></StrictMode>);
    `;

    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: SimpleCdp | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        logLevel: "silent",
        server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
        plugins: [
          {
            name: "b23-e2e-harness",
            resolveId(id) { return id === virtualUrl ? resolvedId : null; },
            load(id) { return id === resolvedId ? harnessCode : null; },
            configureServer(server) {
              server.middlewares.use((req, res, next) => {
                if (req.url === "/__b23__.html") {
                  res.setHeader("content-type", "text/html; charset=utf-8");
                  res.end(`<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script type="module" src="${virtualUrl}"></script></body></html>`);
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
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/__b23__.html` });
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="collab-model-trigger"]'))`, "collab-model-trigger");

      // 1. Open Collab unified model popover, verify 1-click Follow Main + host picker + unified rail, then select a cloud/ACP model & switch back to Follow Main
      await cdp.eval(`document.querySelector('[data-testid="collab-model-trigger"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="collab-unified-model-popover"]'))`, "collab-unified-model-popover");

      const popoverAudit = await cdp.eval<{
        hasFollowBtn: boolean;
        hasHostBar: boolean;
        hasSearch: boolean;
        hasApiTab: boolean;
        followHitSelf: boolean;
        diag?: string;
      }>(`(() => {
        const follow = document.querySelector('[data-testid="collab-ump-follow-main-btn"]');
        const r = follow.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          hasFollowBtn: Boolean(follow),
          hasHostBar: Boolean(document.querySelector('[data-testid="collab-ump-host-bar"]')),
          hasSearch: Boolean(document.querySelector('.v3-ump-search-input')),
          hasApiTab: Boolean(document.querySelector('[data-testid="assistant-driver-api-pane-btn"]')),
          followHitSelf: Boolean(hit && (hit === follow || follow.contains(hit))),
          diag: JSON.stringify({ rect: r, hitTag: hit?.tagName, hitCls: hit?.className }),
        };
      })()`);
      assert.equal(popoverAudit.hasFollowBtn, true);
      assert.equal(popoverAudit.hasHostBar, true);
      assert.equal(popoverAudit.hasSearch, true);
      assert.equal(popoverAudit.hasApiTab, true);
      assert.equal(popoverAudit.followHitSelf, true, `follow btn hit check failed: ${popoverAudit.diag}`);

      // Click API Models tab and select first API model -> instant save & close
      await cdp.eval(`document.querySelector('[data-testid="assistant-driver-api-pane-btn"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('.v3-ump-list .v3-ump-row'))`, "api model row");
      await cdp.eval(`document.querySelector('.v3-ump-list .v3-ump-row').click(); true`);
      await cdp.waitUntil(`!document.querySelector('[data-testid="collab-unified-model-popover"]')`, "popover closed after select");
      const afterCloud = await cdp.eval<{ executionMode: string; model?: string }>(`window.__getBotModel()`);
      assert.equal(afterCloud.executionMode, "cloud");

      // Reopen & 1-click Follow Main
      await cdp.eval(`document.querySelector('[data-testid="collab-model-trigger"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="collab-ump-follow-main-btn"]'))`, "follow btn reopened");
      await cdp.eval(`document.querySelector('[data-testid="collab-ump-follow-main-btn"]').click(); true`);
      await cdp.waitUntil(`!document.querySelector('[data-testid="collab-unified-model-popover"]')`, "popover closed after follow_main");
      const afterFollow = await cdp.eval<{ executionMode: string }>(`window.__getBotModel()`);
      assert.equal(afterFollow.executionMode, "follow_main");

      // Open Effort slider popover & click high
      await cdp.eval(`document.querySelector('[data-testid="collab-effort-trigger"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="collab-effort-high"]'))`, "effort slider high stop");
      await cdp.eval(`document.querySelector('[data-testid="collab-effort-high"]').click(); true`);
      await cdp.waitUntil(`!document.querySelector('[data-testid="collab-effort-popover"]')`, "effort popover closed");
      const afterEffort = await cdp.eval<{ thinkingEffort: string }>(`window.__getBotModel()`);
      assert.equal(afterEffort.thinkingEffort, "high");

      // 2. Verify MobileAssistantConfigPanel 4-tab bar & expand Style card in Voice tab
      const tabs = await cdp.eval<string[]>(`[...document.querySelectorAll('.pso-mobile-config-tabs button[role="tab"]')].map((b) => b.textContent.trim())`);
      assert.deepEqual(tabs, ["回复方式", "服务商与模型", "名字与语音", "记忆"]);
      await cdp.eval(`document.querySelector('[data-testid="assistant-style-toggle-btn"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="assistant-style-instruction-input"]'))`, "style input expanded");

      // 3. Switch to Memory Studio tab, test unified inline create, category filter, inline edit, duplicate merge, Light & Dark overflow=0
      await cdp.eval(`window.__setTab("memories"); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="memory-create-btn"]'))`, "memory create button");

      for (const theme of ["light", "dark"] as const) {
        await cdp.eval(`window.__setTheme(${JSON.stringify(theme)}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const overflow = await cdp.eval<number>(`Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`);
        assert.ok(overflow <= 1, `[${theme}] horizontal overflow: ${overflow}px`);
      }

      // Open unified inline create form and add a rule memory
      await cdp.eval(`document.querySelector('[data-testid="memory-create-btn"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('#amm-fact-input'))`, "inline create form open");
      await cdp.eval(`(() => {
        const input = document.querySelector('#amm-fact-input');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, '正式发版前必须跑完整验收测试');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await cdp.eval(`document.querySelector('[data-testid="memory-form-submit"]').click(); true`);
      await cdp.waitUntil(`(document.querySelector('[data-testid="memory-stats-summary"]')?.textContent || '').includes('13 条记忆')`, "13 memories after create");

      // Expand compact overview disclosure & filter by 工作规则
      await cdp.eval(`(() => {
        const d = document.querySelector('[data-testid="memory-overview-disclosure"]');
        if (d && !d.open) document.querySelector('[data-testid="memory-overview-toggle"]')?.click();
        return true;
      })()`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="memory-studio-cat-rule"]')?.getBoundingClientRect()?.height)`, "category bar expanded");
      await cdp.eval(`document.querySelector('[data-testid="memory-studio-cat-rule"]').click(); true`);
      const ruleText = await cdp.eval<string>(`document.querySelector('[data-testid="assistant-memory-list"]')?.textContent || ''`);
      assert.match(ruleText, /正式发版前必须跑完整验收测试/);

      // Inline edit the selected memory
      await cdp.eval(`document.querySelector('[data-testid="memory-edit-btn"]').click(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="memory-inline-editor"]'))`, "inline editor open");
      await cdp.eval(`(() => {
        const ta = document.querySelector('[data-testid="memory-inline-fact-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '正式发版前必须跑完整验收测试并核对截图');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await cdp.eval(`document.querySelector('[data-testid="memory-inline-save-btn"]').click(); true`);
      await cdp.waitUntil(`!document.querySelector('[data-testid="memory-inline-editor"]')`, "inline editor closed");
      const updatedDetail = await cdp.eval<string>(`document.querySelector('[data-testid="assistant-memory-detail"]')?.textContent || ''`);
      assert.match(updatedDetail, /并核对截图/);

      // Duplicate detection & 1-click merge
      await cdp.eval(`window.__injectDupMemory(); true`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="memory-dedup-banner"]'))`, "dedup banner visible");
      await cdp.eval(`document.querySelector('[data-testid="memory-dedup-merge-btn"]').click(); true`);
      await cdp.waitUntil(`!document.querySelector('[data-testid="memory-dedup-banner"]')`, "dedup banner cleared after merge");

      assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
      assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS });
    }
  });
});
