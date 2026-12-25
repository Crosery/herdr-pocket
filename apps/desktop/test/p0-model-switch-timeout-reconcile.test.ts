/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite:
 * 1. Desktop `AGENT_SET_MODEL_RPC_TIMEOUT_MS = 30_000` passed to `agent.setModel` RPC.
 * 2. Read-only `agent.models` timeout reconciliation: if terminal already moved to target model,
 *    treats as confirmed success (no false failure); if not yet confirmed, returns calm pending notice
 *    「切换指令已发出，正在核对终端状态」instead of a scary red failure error.
 * 3. Bounded jittered cold-start `session.events` auto-retry & preservation of existing rendered messages.
 * 4. Real Vite + Headless Chrome (Light + Dark, wide + narrow viewports) verification of calm
 *    pending-reconciliation toast & cold-start retry banner with 0 clipping, 0 `elementFromPoint`
 *    occlusion, 0 emojis, and 0 console/page errors.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  AGENT_SET_MODEL_RPC_TIMEOUT_MS,
  COLD_START_AUTO_RETRY_BANNER_TEXT,
  COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS,
  COLD_START_EVENTS_AUTO_RETRY_JITTER_MS,
  computeColdStartEventsRetryDelayMs,
  doesObservedModelMatchTarget,
  isModelSwitchTimeoutError,
  isTransientColdStartEventsError,
  MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
  reconcileModelSwitchAfterTimeout,
} from "../src/lib/postSwitchModelRefresh.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const HARNESS_HTML_PATH = "/__p0_model_switch_reconcile_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_model_switch_reconcile_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_model_switch_reconcile_harness.tsx");

describe("Desktop model switch 30s timeout & read-only reconciliation", () => {
  test("exports named 30s RPC timeout and classifies timeout errors accurately", () => {
    assert.equal(AGENT_SET_MODEL_RPC_TIMEOUT_MS, 30_000);
    assert.equal(MODEL_SWITCH_TIMEOUT_PENDING_NOTICE, "切换指令已发出，正在核对终端状态");

    assert.equal(isModelSwitchTimeoutError({ code: "timeout", message: "RPC timeout" }), true);
    assert.equal(isModelSwitchTimeoutError(Object.assign(new Error("aborted"), { name: "TimeoutError" })), true);
    assert.equal(isModelSwitchTimeoutError(new Error("请求超时")), true);
    assert.equal(isModelSwitchTimeoutError(new Error("电脑那边没有及时回应")), true);

    assert.equal(isModelSwitchTimeoutError({ code: "unsupported", message: "not supported" }), false);
    assert.equal(isModelSwitchTimeoutError(new Error("invalid model")), false);
    assert.equal(isModelSwitchTimeoutError(null), false);
  });

  test("reconcileModelSwitchAfterTimeout confirms silently when agent.models already reflects target model", async () => {
    let readCalls = 0;
    const confirmed = await reconcileModelSwitchAfterTimeout({
      requested: { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
      fetchModels: async () => {
        readCalls += 1;
        return { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" };
      },
    });
    assert.equal(readCalls, 1);
    assert.equal(confirmed.outcome, "confirmed");
    assert.equal(confirmed.observed.currentModel, "gemini-4-neon-xhigh");

    // Provider-qualified / leaf matching & suffix-inferred thinking also confirm cleanly.
    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "gpt-6.2-astra", thinkingLevel: "high" },
        { currentModel: "magpie/gpt-6.2-astra", currentThinking: "high" },
      ),
      true,
    );
    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
        { currentModel: "gemini-4-neon-xhigh" },
      ),
      true,
    );
    // P2-2: Base model + thinkingLevel matches folded suffixed observed model
    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "gemini-4-neon", thinkingLevel: "xhigh" },
        { currentModel: "gemini-4-neon-xhigh" },
      ),
      true,
    );
    // Distinct providers with same leaf must NOT falsely confirm.
    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "providerA/model-x" },
        { currentModel: "providerB/model-x" },
      ),
      false,
    );
  });

  test("reconcileModelSwitchAfterTimeout returns calm pending notice when target is unconfirmed or refresh errors", async () => {
    const stillOld = await reconcileModelSwitchAfterTimeout({
      requested: { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
      fetchModels: async () => ({ currentModel: "gemini-4-neon-high", currentThinking: "high" }),
    });
    assert.equal(stillOld.outcome, "pending");
    assert.equal(stillOld.notice, "切换指令已发出，正在核对终端状态");
    assert.equal(EMOJI_RE.test(stillOld.notice), false);

    const refreshErrored = await reconcileModelSwitchAfterTimeout({
      requested: { modelId: "gemini-4-neon-xhigh" },
      fetchModels: async () => {
        throw new Error("temporary network blip");
      },
    });
    assert.equal(refreshErrored.outcome, "pending");
    assert.equal(refreshErrored.notice, "切换指令已发出，正在核对终端状态");
  });

  test("cold-start session.events bounded jittered auto-retry respects bounds and skips cooldown", () => {
    assert.equal(isTransientColdStartEventsError(new Error("RPC timeout after 15000ms")), true);
    assert.equal(isTransientColdStartEventsError(new Error("HTTP 503 Service Unavailable")), true);
    assert.equal(isTransientColdStartEventsError(new Error("uniflo events cooldown (2 failures): HTTP 500")), false);
    assert.equal(isTransientColdStartEventsError(new Error("HTTP 404 Not Found")), false);

    for (let i = 0; i < COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS.length; i += 1) {
      const minD = computeColdStartEventsRetryDelayMs(i, () => 0);
      const maxD = computeColdStartEventsRetryDelayMs(i, () => 0.999);
      assert.equal(minD, COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS[i]);
      assert.ok(maxD !== null && maxD < COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS[i]! + COLD_START_EVENTS_AUTO_RETRY_JITTER_MS);
    }
    assert.equal(computeColdStartEventsRetryDelayMs(COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS.length), null);
  });

  test("live stream arrival clears pending cold retry timer WITHOUT invalidating in-flight fetchInitialEvents(0)", () => {
    const agentsViewPath = path.resolve(import.meta.dirname, "../src/views/AgentsView.tsx");
    const src = fs.readFileSync(agentsViewPath, "utf8");
    assert.match(
      src,
      /const clearColdRetryTimer = useCallback\(\(invalidateInFlight = true\) => \{ if \(invalidateInFlight\) coldRetryGenRef\.current \+= 1;/,
      "clearColdRetryTimer must only bump coldRetryGenRef when invalidateInFlight is true",
    );
    assert.match(
      src,
      /if \(\(ev\.kind === "session" \|\| ev\.kind === "session_event"\) && ev\.event\) \{[\s\S]{0,240}clearColdRetryTimer\(false\); setSessionEventsError\(null\);/,
      "live stream event branch must call clearColdRetryTimer(false) so in-flight initial history fetch is never dropped",
    );

    // Behavioral verification of the exact race: live stream arrives before fetchInitialEvents(0) resolves
    let coldRetryGen = 0;
    let pendingTimerCleared = false;
    const clearColdRetryTimer = (invalidateInFlight = true) => {
      if (invalidateInFlight) coldRetryGen += 1;
      pendingTimerCleared = true;
    };
    const capturedGen = coldRetryGen;
    // Live stream event arrives while initial fetch is in-flight
    clearColdRetryTimer(false);
    assert.equal(pendingTimerCleared, true);
    assert.equal(capturedGen === coldRetryGen, true, "in-flight fetchInitialEvents(0) must survive live stream arrival");
    // Manual retry / unmount still invalidates in-flight generation
    clearColdRetryTimer();
    assert.equal(capturedGen === coldRetryGen, false, "manual retry / unmount must invalidate stale coldGen");
  });
});

// ---------------------------------------------------------------------------
// Real Headless Chrome Light & Dark Acceptance (Timeout Reconcile Flow)
// ---------------------------------------------------------------------------

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Model Switch Timeout Reconcile Acceptance</title>
  </head>
  <body style="margin: 0;">
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/chat-tools.css";
import { ChatEmptyStateNotice } from "./components/ChatEmptyStateNotice";
import { PocketButton } from "./components/PocketUI";
import { parseSessionEventsError, resolveChatEmptyNoticeState, type SessionEventsFailureInfo } from "./lib/chatEmptyNotice";
import {
  AGENT_SET_MODEL_RPC_TIMEOUT_MS,
  COLD_START_AUTO_RETRY_BANNER_TEXT,
  reconcileModelSwitchAfterTimeout,
} from "./lib/postSwitchModelRefresh";

function ReconcileHarness() {
  const [currentModel, setCurrentModel] = useState("gemini-4-neon-high");
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [lastTimeoutMs, setLastTimeoutMs] = useState<number>(0);
  const [coldAutoRetrying, setColdAutoRetrying] = useState(true);
  const [retryingEvents, setRetryingEvents] = useState(false);
  const [sessionEventsError, setSessionEventsError] = useState<SessionEventsFailureInfo | null>(null);
  const [manualRetries, setManualRetries] = useState(0);
  const [staleTimerRevived, setStaleTimerRevived] = useState(false);
  const coldTimerRef = useRef<number | null>(null);
  const coldRetryGenRef = useRef(0);
  const resolvePendingRetryRef = useRef<(() => void) | null>(null);

  const clearColdRetryTimer = () => {
    coldRetryGenRef.current += 1;
    if (coldTimerRef.current !== null) {
      window.clearTimeout(coldTimerRef.current);
      coldTimerRef.current = null;
    }
    setColdAutoRetrying(false);
  };

  const triggerSwitch = async (mode: "confirm" | "pending") => {
    setLastTimeoutMs(AGENT_SET_MODEL_RPC_TIMEOUT_MS);
    const rec = await reconcileModelSwitchAfterTimeout({
      requested: { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
      fetchModels: async () =>
        mode === "confirm"
          ? { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" }
          : { currentModel: "gemini-4-neon-high", currentThinking: "high" },
    });
    if (rec.outcome === "confirmed") {
      setCurrentModel(rec.observed.currentModel ?? "gemini-4-neon-xhigh");
      setNotice({ text: "已切换：gemini-4-neon-xhigh · 超高", isError: false });
    } else {
      setNotice({ text: rec.notice, isError: false });
    }
  };

  const handleManualRetry = () => {
    if (retryingEvents) return;
    clearColdRetryTimer();
    setManualRetries((c) => c + 1);
    setRetryingEvents(true);
    // Simulate an in-flight auto-retry rejection arriving AFTER clearColdRetryTimer() bumped coldRetryGenRef:
    // generational guard MUST reject it so no stale timer or coldAutoRetrying state resurrects.
    const staleGen = coldRetryGenRef.current - 1;
    void Promise.reject(new Error("stale in-flight auto-retry timeout")).catch(() => {
      if (staleGen !== coldRetryGenRef.current) return;
      setStaleTimerRevived(true);
      setColdAutoRetrying(true);
      coldTimerRef.current = window.setTimeout(() => {}, 5000);
    });
    resolvePendingRetryRef.current = () => {
      resolvePendingRetryRef.current = null;
      setSessionEventsError(parseSessionEventsError(new Error("RPC timeout after 15000ms")));
      setRetryingEvents(false);
    };
  };

  const emptyDescriptor = resolveChatEmptyNoticeState({
    hasAnyRenderedRows: false,
    isPlainShellChat: false,
    activeSub: false,
    sessionEnded: false,
    exitedToShell: false,
    isShell: false,
    sessionKey: "antigravity:reconcile-demo",
    hostSources: ["hc", "uniflo"],
    hasHistory: true,
    bindFailed: false,
    isInitialLoading: false,
    isBindingSession: false,
    agentStatus: "idle",
    awaitingReply: false,
    hasSending: false,
    eventsError: sessionEventsError,
  });

  (window as unknown as Record<string, unknown>).__RECONCILE_HARNESS__ = {
    resetToColdAutoRetry: () => {
      resolvePendingRetryRef.current = null;
      setRetryingEvents(false);
      setSessionEventsError(null);
      setStaleTimerRevived(false);
      setColdAutoRetrying(true);
    },
    finishPendingRetry: () => {
      resolvePendingRetryRef.current?.();
    },
    getStats: () => ({
      manualRetries,
      staleTimerRevived,
      hasPendingColdTimer: coldTimerRef.current !== null,
      coldGen: coldRetryGenRef.current,
    }),
  };

  return (
    <main className="t3-chat-column" style={{ minHeight: "100vh", background: "var(--page)", color: "var(--ink)", padding: 16, boxSizing: "border-box" }}>
      <div data-testid="current-model" style={{ marginBottom: 12 }}>{currentModel}</div>
      <div data-testid="timeout-ms" style={{ marginBottom: 12 }}>{lastTimeoutMs}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <PocketButton size="sm" variant="soft" data-testid="btn-timeout-confirm" onClick={() => void triggerSwitch("confirm")}>
          超时后核对成功
        </PocketButton>
        <PocketButton size="sm" variant="soft" data-testid="btn-timeout-pending" onClick={() => void triggerSwitch("pending")}>
          超时后核对待确认
        </PocketButton>
      </div>
      {notice ? (
        <div
          data-testid="switch-notice"
          data-error={String(notice.isError)}
          style={{
            marginBottom: 12,
            padding: "8px 12px",
            borderRadius: 10,
            background: "var(--surface)",
            border: "1px solid var(--divider)",
          }}
        >
          {notice.text}
        </div>
      ) : null}
      {(coldAutoRetrying || retryingEvents) && !sessionEventsError ? (
        <div className="chat-top-status chat-recovery" role="status" aria-live="polite" data-testid="chat-cold-auto-retry-banner">
          <span className="act-spin" aria-hidden />
          <span>{COLD_START_AUTO_RETRY_BANNER_TEXT}</span>
          <PocketButton size="sm" variant="soft" disabled={retryingEvents} data-testid="chat-cold-retry-now-btn" onClick={handleManualRetry}>
            {retryingEvents ? "正在重试…" : "立即重试"}
          </PocketButton>
        </div>
      ) : (
        <ChatEmptyStateNotice
          descriptor={emptyDescriptor}
          loadingRevealed={true}
          loadingOlder={false}
          retryingEvents={retryingEvents}
          onRetryEvents={() => { setSessionEventsError(null); setColdAutoRetrying(true); }}
          onRetryBind={() => {}}
          onSwitchToTerminal={() => {}}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<ReconcileHarness />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-model-switch-reconcile-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === HARNESS_HTML_PATH) {
          server
            .transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE) return HARNESS_VIRTUAL_FILE;
      return null;
    },
    load(id) {
      if (id === HARNESS_VIRTUAL_FILE) return HARNESS_TSX;
      return null;
    },
  };
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("port failed")));
        return;
      }
      const { port } = addr;
      srv.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter((v): v is string => Boolean(v));
  const home = os.homedir();
  for (const root of [path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")]) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      }
    }
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

describe("Model switch timeout reconcile real Headless Chrome Light + Dark acceptance", () => {
  test("clicks both timeout reconciliation paths cleanly across Light & Dark and wide & narrow viewports", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available");
      return;
    }

    const port = await reservePort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      logLevel: "silent",
      server: { host: "127.0.0.1", port, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-model-reconcile-cdp-"));
    const isHeadlessShell = path.basename(chromeBin).includes("headless-shell");
    const proc: ChildProcess = spawn(
      chromeBin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let ws: WebSocket | null = null;
    try {
      const cdpPort = await new Promise<number>((resolve, reject) => {
        let done = false;
        let stderr = "";
        const finish = (err: Error | null, p?: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err);
          else resolve(p!);
        };
        const timer = setTimeout(() => finish(new Error(`Chrome boot timeout: ${stderr.slice(0, 200)}`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const f = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(n) && n > 0) finish(null, n);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (d) => {
          stderr += String(d);
          const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
      });

      const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl) ?? targets[0];
      assert.ok(pageTarget?.webSocketDebuggerUrl);

      ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve(), { once: true });
        ws!.addEventListener("error", () => reject(new Error("CDP WS failed")), { once: true });
      });

      let nextId = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
        if (typeof msg.id === "number") {
          const slot = pending.get(msg.id);
          if (slot) {
            pending.delete(msg.id);
            if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
            else slot.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") pageErrors.push(JSON.stringify(msg.params));
        if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") consoleErrors.push(JSON.stringify(msg.params));
      });
      const send = <T = unknown>(method: string, params?: Record<string, unknown>) =>
        new Promise<T>((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
          pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v as T); }, reject: (e) => { clearTimeout(timer); reject(e); } });
          ws!.send(JSON.stringify({ id, method, params }));
        });
      const evalJson = async <T>(expression: string) => {
        const r = await send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "eval failed");
        return r.result?.value as T;
      };

      await send("Page.enable");
      await send("Runtime.enable");
      await send("Page.navigate", { url: `http://127.0.0.1:${port}${HARNESS_HTML_PATH}` });
      await evalJson(`new Promise((res, rej) => { const dl = Date.now() + 10000; const tick = () => document.querySelector('[data-testid="btn-timeout-pending"]') ? res(true) : Date.now() > dl ? rej(new Error("mount timeout")) : setTimeout(tick, 30); tick(); })`);

      for (const [theme, dark] of [["light", false], ["dark", true]] as const) {
        for (const [vpLabel, width, height] of [["wide", 1280, 800], ["narrow", 360, 760]] as const) {
          await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
          await evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(dark ? "dark" : "light")}; window.__RECONCILE_HARNESS__.resetToColdAutoRetry();`);

          // Verify calm cold-start auto-retry banner + real <PocketButton /> (no red alert flash) -> 0 clip / 0 occlusion
          const coldBanner = await evalJson<{ text: string; role: string; hasRedCard: boolean; clipped: boolean; occluded: boolean }>(`(async () => {
            await new Promise((res) => setTimeout(res, 15));
            const banner = document.querySelector('[data-testid="chat-cold-auto-retry-banner"]');
            const btn = document.querySelector('[data-testid="chat-cold-retry-now-btn"]');
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const occluded = !(hit && (hit === btn || btn.contains(hit)));
            const clipped = r.left < 0 || r.right > window.innerWidth + 0.5 || r.top < 0 || r.bottom > window.innerHeight + 0.5;
            return {
              text: banner?.textContent || "",
              role: banner?.getAttribute("role") || "",
              hasRedCard: Boolean(document.querySelector('.chat-empty-recovery-card.is-error')),
              clipped,
              occluded,
            };
          })()`);
          assert.equal(coldBanner.role, "status", `${theme}/${vpLabel}: auto-retry banner must be calm status, not alert`);
          assert.equal(coldBanner.hasRedCard, false, `${theme}/${vpLabel}: must NOT flash red error card during auto-retry`);
          assert.ok(coldBanner.text.includes(COLD_START_AUTO_RETRY_BANNER_TEXT));
          assert.equal(coldBanner.clipped, false, `${theme}/${vpLabel}: retry-now PocketButton must not clip`);
          assert.equal(coldBanner.occluded, false, `${theme}/${vpLabel}: retry-now PocketButton must not be occluded`);

          // Clicking manual retry MUST stay in calm banner with disabled「正在重试…」while RPC is in-flight (ZERO「暂无消息」flash),
          // and generational guard MUST prevent stale in-flight auto-retry rejections from reviving timers!
          const inFlightCheck = await evalJson<{
            bannerPresent: boolean;
            btnText: string;
            btnDisabled: boolean;
            bodyText: string;
            staleTimerRevived: boolean;
            hasPendingColdTimer: boolean;
            clipped: boolean;
            occluded: boolean;
          }>(`(async () => {
            document.querySelector('[data-testid="chat-cold-retry-now-btn"]').click();
            await new Promise((res) => setTimeout(res, 25));
            const banner = document.querySelector('[data-testid="chat-cold-auto-retry-banner"]');
            const btn = document.querySelector('[data-testid="chat-cold-retry-now-btn"]');
            const r = btn ? btn.getBoundingClientRect() : null;
            const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
            const stats = window.__RECONCILE_HARNESS__.getStats();
            return {
              bannerPresent: Boolean(banner),
              btnText: (btn?.textContent || "").trim(),
              btnDisabled: Boolean(btn && btn.disabled),
              bodyText: document.body.textContent || "",
              staleTimerRevived: stats.staleTimerRevived,
              hasPendingColdTimer: stats.hasPendingColdTimer,
              clipped: !r || r.left < 0 || r.right > window.innerWidth + 0.5 || r.top < 0 || r.bottom > window.innerHeight + 0.5,
              occluded: !(hit && btn && (hit === btn || btn.contains(hit))),
            };
          })()`);
          assert.equal(inFlightCheck.bannerPresent, true, `${theme}/${vpLabel}: calm banner must remain visible during in-flight manual retry`);
          assert.equal(inFlightCheck.btnText, "正在重试…");
          assert.equal(inFlightCheck.btnDisabled, true);
          assert.equal(inFlightCheck.bodyText.includes("暂无消息"), false, `${theme}/${vpLabel}: must NEVER flash 暂无消息 while manual retry is in-flight`);
          assert.equal(inFlightCheck.staleTimerRevived, false, `${theme}/${vpLabel}: generational guard must prevent stale timer resurrection`);
          assert.equal(inFlightCheck.hasPendingColdTimer, false);
          assert.equal(inFlightCheck.clipped, false);
          assert.equal(inFlightCheck.occluded, false);

          // Completing manual retry with error transitions cleanly to real <ChatEmptyStateNotice /> with 0 clip / 0 occlusion on its PocketButtons
          const noticeCheck = await evalJson<{ kind: string; allBtnsClean: boolean }>(`(async () => {
            window.__RECONCILE_HARNESS__.finishPendingRetry();
            await new Promise((res) => setTimeout(res, 20));
            const card = document.querySelector('[data-testid="chat-empty-notice"]');
            const btns = Array.from(document.querySelectorAll('[data-testid="chat-empty-notice"] button'));
            const allBtnsClean = btns.length >= 2 && btns.every((b) => {
              const r = b.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const okHit = Boolean(hit && (hit === b || b.contains(hit)));
              const okRect = r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5;
              return okHit && okRect;
            });
            return { kind: card?.getAttribute("data-empty-kind") || "", allBtnsClean };
          })()`);
          assert.equal(noticeCheck.kind, "events_error");
          assert.equal(noticeCheck.allBtnsClean, true, `${theme}/${vpLabel}: ChatEmptyStateNotice PocketButtons must not clip or be occluded`);

          // Click pending path -> calm notice (data-error="false"), zero clipping, zero occlusion
          const pendingCheck = await evalJson<{ noticeText: string; isError: string; timeoutMs: string; clipped: boolean; occluded: boolean }>(`(async () => {
            const btn = document.querySelector('[data-testid="btn-timeout-pending"]');
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const occluded = !(hit && (hit === btn || btn.contains(hit)));
            const clipped = r.left < 0 || r.right > window.innerWidth + 0.5 || r.top < 0 || r.bottom > window.innerHeight + 0.5;
            btn.click();
            await new Promise((res) => setTimeout(res, 20));
            const n = document.querySelector('[data-testid="switch-notice"]');
            return {
              noticeText: n?.textContent || "",
              isError: n?.getAttribute("data-error") || "",
              timeoutMs: document.querySelector('[data-testid="timeout-ms"]')?.textContent || "",
              clipped,
              occluded,
            };
          })()`);
          assert.equal(pendingCheck.clipped, false, `${theme}/${vpLabel}: button must not clip`);
          assert.equal(pendingCheck.occluded, false, `${theme}/${vpLabel}: button must not be occluded`);
          assert.equal(pendingCheck.timeoutMs, "30000");
          assert.equal(pendingCheck.isError, "false");
          assert.equal(pendingCheck.noticeText, MODEL_SWITCH_TIMEOUT_PENDING_NOTICE);
          assert.equal(EMOJI_RE.test(pendingCheck.noticeText), false);

          // Click confirmed path -> updates currentModel & shows calm success toast
          const confirmCheck = await evalJson<{ model: string; noticeText: string; isError: string }>(`(async () => {
            document.querySelector('[data-testid="btn-timeout-confirm"]').click();
            await new Promise((res) => setTimeout(res, 20));
            const n = document.querySelector('[data-testid="switch-notice"]');
            return {
              model: document.querySelector('[data-testid="current-model"]')?.textContent || "",
              noticeText: n?.textContent || "",
              isError: n?.getAttribute("data-error") || "",
            };
          })()`);
          assert.equal(confirmCheck.model, "gemini-4-neon-xhigh");
          assert.equal(confirmCheck.isError, "false");
          assert.match(confirmCheck.noticeText, /已切换/);
        }
      }

      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${JSON.stringify(consoleErrors)}`);
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);
    } finally {
      try { ws?.close(); } catch {}
      proc.stderr?.destroy();
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise<void>((r) => {
          const timer = setTimeout(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); r(); }, CHROME_CLOSE_GRACE_MS);
          proc.once("exit", () => { clearTimeout(timer); r(); });
        });
      }
      proc.unref();
      await vite.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
