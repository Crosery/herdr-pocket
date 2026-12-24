/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite:
 * Desktop ChatUI `session.events` timeout / RPC failure / `uniflo events cooldown` handling.
 *
 * Verifies:
 * 1. Genuine loaded empty history renders `"暂无消息"` (`kind: "empty"`).
 * 2. `session.events` timeout / network / RPC failure with 0 rendered rows NEVER renders `"暂无消息"`;
 *    renders `"加载对话失败"` + sanitized reason summary + one-click「重试加载」+「查看终端」.
 * 3. `uniflo events cooldown` (error string OR server cooldown marker) with 0 rows NEVER renders `"暂无消息"`;
 *    renders `"对话同步短暂冷却中"` + cooldown summary + one-click「立即重试」+「查看终端」.
 * 4. When messages are ALREADY rendered (`hasAnyRenderedRows === true`), subsequent errors/cooldowns
 *    degrade gracefully and keep existing messages visible (`kind: "none"`).
 * 5. Real Vite + Real Headless Chrome (Light + Dark, wide 1280x800 + narrow 360x760):
 *    - 0 clipping, 0 `elementFromPoint` occlusion on every visible button, 0 emojis,
 *    - clicking retry invokes real async refetch and transitions cleanly to messages (or genuine empty),
 *    - 0 console errors and 0 uncaught page errors.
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
  createSessionEventsRetryGuard,
  extractResponseCooldownFailure,
  isUnifloEventsCooldownError,
  parseSessionEventsError,
  resolveChatEmptyNoticeState,
  type ChatEmptyNoticeResolveInput,
} from "../src/lib/chatEmptyNotice.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 15;
const RM_RETRY_DELAY_MS = 100;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const HARNESS_HTML_PATH = "/__p0_chat_empty_error_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_chat_empty_error_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_chat_empty_error_harness.tsx");

const baseInput: ChatEmptyNoticeResolveInput = {
  hasAnyRenderedRows: false,
  isPlainShellChat: false,
  activeSub: false,
  sessionEnded: false,
  exitedToShell: false,
  isShell: false,
  sessionKey: "antigravity:sess-demo-1",
  hostSources: ["hc", "uniflo"],
  hasHistory: true,
  bindFailed: false,
  isInitialLoading: false,
  isBindingSession: false,
  agentStatus: "idle",
  awaitingReply: false,
  hasSending: false,
};

describe("chatEmptyNotice pure classification & error parsing", () => {
  test("genuine loaded empty session classifies as empty (暂无消息) while quiet fresh session stays none", () => {
    const empty = resolveChatEmptyNoticeState({ ...baseInput });
    assert.equal(empty.kind, "empty");
    assert.equal(empty.title, "暂无消息");

    const freshQuiet = resolveChatEmptyNoticeState({
      ...baseInput,
      sessionKey: undefined,
      hasHistory: false,
    });
    assert.equal(freshQuiet.kind, "none");
  });

  test("session.events timeout and RPC failures with 0 rows classify as events_error (never empty/暂无消息)", () => {
    for (const err of [
      new Error("RPC timeout after 12000ms"),
      { code: "timeout", message: "request timed out" },
      new Error("HTTP 502 Bad Gateway"),
      new Error("connect ECONNREFUSED 127.0.0.1:7311"),
      new Error("internal error on /v1/sessions/demo/events"),
    ]) {
      const state = resolveChatEmptyNoticeState({ ...baseInput, eventsError: err });
      assert.equal(state.kind, "events_error");
      assert.equal(state.title, "加载对话失败");
      assert.equal(state.retryLabel, "重试加载");
      assert.equal(state.showTerminalAction, true);
      assert.ok(state.detail && state.detail.length > 0);
      assert.doesNotMatch(state.title, /暂无消息/);
      assert.doesNotMatch(state.detail!, /\/v1\//);
      assert.equal(EMOJI_RE.test(`${state.title} ${state.detail}`), false);
    }
  });

  test("uniflo events cooldown (error message OR server cooldown marker) with 0 rows classifies as uniflo_cooldown (never empty)", () => {
    const cooldownErr = new Error("uniflo events cooldown (3 failures): HTTP 500 Internal Server Error");
    assert.equal(isUnifloEventsCooldownError(cooldownErr), true);

    const parsed = parseSessionEventsError(cooldownErr);
    assert.ok(parsed);
    assert.equal(parsed.kind, "uniflo_cooldown");
    assert.equal(parsed.isCooldown, true);
    assert.equal(parsed.failureCount, 3);
    assert.match(parsed.summary, /冷却/);
    assert.match(parsed.summary, /HTTP 500/);

    const state = resolveChatEmptyNoticeState({ ...baseInput, eventsError: cooldownErr });
    assert.equal(state.kind, "uniflo_cooldown");
    assert.equal(state.title, "对话同步短暂冷却中");
    assert.equal(state.retryLabel, "立即重试");
    assert.equal(state.showTerminalAction, true);
    assert.doesNotMatch(state.title, /暂无消息/);

    // Server response marker (`{ events: [], cooldown: true }`) is also caught cleanly.
    const respCd = extractResponseCooldownFailure({
      sessionKey: "antigravity:sess-demo-1",
      events: [],
      cooldown: true,
      message: "uniflo events cooldown (2 failures): request timed out",
    });
    assert.ok(respCd);
    assert.equal(respCd.isCooldown, true);
    const respState = resolveChatEmptyNoticeState({ ...baseInput, eventsError: respCd });
    assert.equal(respState.kind, "uniflo_cooldown");
    assert.match(respState.detail!, /超时/);

    // Non-empty response with cooldown marker must NOT trigger empty-notice failure.
    assert.equal(
      extractResponseCooldownFailure({ events: [{ id: "1", ts: 1, kind: "assistant", text: "hi" }], cooldown: true }),
      null,
    );
  });

  test("existing rendered rows degrade gracefully (kind=none) even during timeout or uniflo cooldown", () => {
    for (const err of [
      new Error("RPC timeout"),
      new Error("uniflo events cooldown (4 failures): HTTP 500"),
    ]) {
      const state = resolveChatEmptyNoticeState({
        ...baseInput,
        hasAnyRenderedRows: true,
        eventsError: err,
      });
      assert.equal(state.kind, "none");
    }
  });

  test("subagent empty, timeout, and cooldown states classify accurately", () => {
    assert.equal(resolveChatEmptyNoticeState({ ...baseInput, activeSub: true }).kind, "empty");
    assert.equal(
      resolveChatEmptyNoticeState({
        ...baseInput,
        activeSub: true,
        eventsError: new Error("request timed out"),
      }).kind,
      "events_error",
    );
    assert.equal(
      resolveChatEmptyNoticeState({
        ...baseInput,
        activeSub: true,
        eventsError: new Error("uniflo events cooldown (2 failures): timeout"),
      }).kind,
      "uniflo_cooldown",
    );
  });

  test("real uniflo :5xx suffix, Chinese timeout/offline messages, and secret/path/sessionKey redaction", () => {
    // 1. Real uniflo.ts error format (`: 500` suffix + percent-encoded sessionKey + query string)
    const rawUniflo500 = "uniflo /v1/sessions/antigravity%3A9de488b8-8ae4/events?limit=80&max_text=12000: 500";
    const parsed500 = parseSessionEventsError(new Error(rawUniflo500));
    assert.ok(parsed500);
    assert.equal(parsed500.kind, "rpc_error");
    assert.match(parsed500.summary, /HTTP 500/);
    assert.doesNotMatch(parsed500.summary, /antigravity|9de488b8|\/v1\/|limit=80|max_text/);

    // 2. Cooldown wrapping real uniflo.ts `: 502` error
    const rawCooldown502 =
      "uniflo events cooldown (3 failures): uniflo /v1/sessions/antigravity%3A9de488b8-8ae4/events?limit=80&max_text=12000: 502";
    const parsedCd502 = parseSessionEventsError(new Error(rawCooldown502));
    assert.ok(parsedCd502);
    assert.equal(parsedCd502.kind, "uniflo_cooldown");
    assert.equal(parsedCd502.failureCount, 3);
    assert.match(parsedCd502.summary, /HTTP 502/);
    assert.doesNotMatch(parsedCd502.summary, /antigravity|9de488b8|\/v1\/|limit=80/);

    // 3. Bearer token, query secrets, /private/ /var/ /tmp/ paths, and raw sessionKey must NEVER leak!
    const secretPayload =
      "rpc failed Bearer tok_super_secret_99 ?token=abc123&key=myKey&secret=s1&password=p1&auth=a1 /private/var/folders/x/db.sqlite /tmp/hostd.sock antigravity:9de488b8-8ae4";
    const parsedSecret = parseSessionEventsError(new Error(secretPayload));
    assert.ok(parsedSecret);
    assert.doesNotMatch(
      parsedSecret.summary,
      /Bearer|tok_super_secret|token=|key=|secret=|password=|auth=|\/private\/|\/var\/|\/tmp\/|9de488b8|antigravity:/i,
    );

    // 4. Real Chinese timeout & offline messages classify accurately.
    for (const cnTimeout of ["请求超时", "电脑那边没有及时回应"]) {
      const p = parseSessionEventsError(new Error(cnTimeout));
      assert.ok(p);
      assert.equal(p.kind, "timeout", `expected timeout for "${cnTimeout}"`);
      assert.match(p.summary, /超时/);
    }
    for (const cnOffline of ["这台电脑不在线", "连接断开了", "还没连上服务器"]) {
      const p = parseSessionEventsError(new Error(cnOffline));
      assert.ok(p);
      assert.equal(p.kind, "rpc_error");
      assert.match(p.summary, /主机连接暂时不可用或网络中断/);
    }
  });

  test("createSessionEventsRetryGuard prevents cross-subagent/cross-agent contamination and retry lockouts", () => {
    const guard = createSessionEventsRetryGuard();
    let retrying = false;
    const deliveredSubEvents: Record<string, string[]> = { "sub-A": [], "sub-B": [] };
    const subErrors: Record<string, string | null> = { "sub-A": null, "sub-B": null };

    // 1. User is on sub-A and clicks retry.
    let currentAgent = "dev/hc:1";
    let currentSub: string | undefined = "sub-A";
    const tokenA = guard.begin(currentAgent, currentSub);
    retrying = true;

    // 2. Before sub-A resolves, user switches to sub-B -> invalidate & clear retrying immediately.
    currentSub = "sub-B";
    guard.invalidate();
    retrying = false;

    // 3. sub-B is NOT locked out and initiates its own retry.
    const tokenB = guard.begin(currentAgent, currentSub);
    retrying = true;

    // 4. Late sub-A response & finally arrive -> MUST be ignored and MUST NOT clear sub-B's retrying!
    if (guard.isCurrent(tokenA, currentAgent, currentSub)) {
      deliveredSubEvents["sub-B"].push("LEAKED_FROM_SUB_A");
      subErrors["sub-B"] = "LEAKED_ERR";
    }
    if (guard.isCurrentSeq(tokenA.seq)) {
      retrying = false;
    }
    assert.deepEqual(deliveredSubEvents["sub-B"], []);
    assert.equal(subErrors["sub-B"], null);
    assert.equal(retrying, true, "late sub-A finally must not reset sub-B retrying state");

    // 5. sub-B resolves cleanly -> accepted and clears retrying.
    if (guard.isCurrent(tokenB, currentAgent, currentSub)) {
      deliveredSubEvents["sub-B"].push("OK_SUB_B");
    }
    if (guard.isCurrentSeq(tokenB.seq)) {
      retrying = false;
    }
    assert.deepEqual(deliveredSubEvents["sub-B"], ["OK_SUB_B"]);
    assert.equal(retrying, false);

    // 6. Agent switch invalidates any in-flight main-chat retry cleanly.
    currentSub = undefined;
    const tokenMain = guard.begin(currentAgent, undefined);
    currentAgent = "dev/hc:2";
    guard.invalidate();
    assert.equal(guard.isCurrent(tokenMain, currentAgent, undefined), false);
    assert.equal(guard.isCurrentSeq(tokenMain.seq), false);
  });

  test("adversarial error payloads and full retry transition chains stay bounded, sanitized, and emoji-free", () => {
    const longStack = `HTTP 500 at https://example.com/internal /v1/sessions/secret/events\n    at fetch (file.ts:1:1)\n${"x".repeat(300)}`;
    const parsedLong = parseSessionEventsError(new Error(longStack));
    assert.ok(parsedLong);
    assert.equal(parsedLong.kind, "rpc_error");
    assert.doesNotMatch(parsedLong.summary, /https?:\/\/|\/v1\//);
    assert.equal(EMOJI_RE.test(parsedLong.summary), false);

    // Non-object / empty values return null safely.
    assert.equal(parseSessionEventsError(null), null);
    assert.equal(parseSessionEventsError(undefined), null);
    assert.equal(parseSessionEventsError(""), null);

    // State transition: timeout -> retrying -> cooldown -> retrying -> recovered messages.
    const step1 = resolveChatEmptyNoticeState({
      ...baseInput,
      eventsError: new Error("request timed out"),
    });
    assert.equal(step1.kind, "events_error");

    const step2 = resolveChatEmptyNoticeState({
      ...baseInput,
      isInitialLoading: true,
      eventsError: new Error("request timed out"),
    });
    assert.equal(step2.kind, "loading_history");

    const step3 = resolveChatEmptyNoticeState({
      ...baseInput,
      eventsError: new Error("uniflo events cooldown (2 failures): request timed out"),
    });
    assert.equal(step3.kind, "uniflo_cooldown");
    assert.equal(step3.retryLabel, "立即重试");

    const step4 = resolveChatEmptyNoticeState({
      ...baseInput,
      hasAnyRenderedRows: true,
      eventsError: null,
    });
    assert.equal(step4.kind, "none");
  });
});

// ---------------------------------------------------------------------------
// Real Vite + Real Headless Chrome Light + Dark Acceptance Suite
// ---------------------------------------------------------------------------

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ChatEmptyStateNotice Real Browser Acceptance</title>
  </head>
  <body style="margin: 0;">
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/chat-tools.css";
import { ChatEmptyStateNotice } from "./components/ChatEmptyStateNotice";
import { parseSessionEventsError, resolveChatEmptyNoticeState, type SessionEventsFailureInfo } from "./lib/chatEmptyNotice";

type Mode = "timeout" | "cooldown" | "empty";

function HarnessApp() {
  const [messages, setMessages] = useState<Array<{ id: string; text: string }>>([]);
  const [eventsError, setEventsError] = useState<SessionEventsFailureInfo | null>(() =>
    parseSessionEventsError(new Error("RPC timeout waiting for session.events")),
  );
  const [retrying, setRetrying] = useState(false);
  const [retryCalls, setRetryCalls] = useState(0);
  const [terminalClicks, setTerminalClicks] = useState(0);
  const [nextRetryOutcome, setNextRetryOutcome] = useState<"messages" | "empty" | "cooldown">("messages");
  const pendingResolveRef = React.useRef<(() => void) | null>(null);
  const holdRetryRef = React.useRef(false);

  const descriptor = resolveChatEmptyNoticeState({
    hasAnyRenderedRows: messages.length > 0,
    isPlainShellChat: false,
    activeSub: false,
    sessionEnded: false,
    exitedToShell: false,
    isShell: false,
    sessionKey: "antigravity:browser-demo",
    hostSources: ["hc", "uniflo"],
    hasHistory: true,
    bindFailed: false,
    isInitialLoading: false,
    isBindingSession: false,
    agentStatus: "idle",
    awaitingReply: false,
    hasSending: false,
    eventsError,
  });

  const handleRetry = () => {
    setRetryCalls((c) => c + 1);
    setRetrying(true);
    const outcome = nextRetryOutcome;
    const finish = () => {
      if (outcome === "messages") {
        setEventsError(null);
        setMessages([
          { id: "m-1", text: "重试加载成功：已恢复历史对话第一条消息" },
          { id: "m-2", text: "重试加载成功：已恢复最新回复" },
        ]);
      } else if (outcome === "empty") {
        setEventsError(null);
        setMessages([]);
      } else {
        setMessages([]);
        setEventsError(
          parseSessionEventsError(new Error("uniflo events cooldown (3 failures): HTTP 500 Internal Server Error")),
        );
      }
      setRetrying(false);
    };
    if (holdRetryRef.current) {
      pendingResolveRef.current = finish;
    } else {
      window.setTimeout(finish, 30);
    }
  };

  (window as unknown as Record<string, unknown>).__CHAT_EMPTY_HARNESS__ = {
    setHoldRetry: (hold: boolean) => {
      holdRetryRef.current = hold;
    },
    releaseRetry: () => {
      const fn = pendingResolveRef.current;
      pendingResolveRef.current = null;
      fn?.();
    },
    setScenario: (mode: Mode) => {
      setMessages([]);
      setRetrying(false);
      if (mode === "timeout") {
        setEventsError(parseSessionEventsError(new Error("RPC timeout waiting for session.events")));
      } else if (mode === "cooldown") {
        setEventsError(
          parseSessionEventsError(new Error("uniflo events cooldown (3 failures): HTTP 500 Internal Server Error")),
        );
      } else {
        setEventsError(null);
      }
    },
    setNextRetryOutcome: (outcome: "messages" | "empty" | "cooldown") => {
      setNextRetryOutcome(outcome);
    },
    getStats: () => ({
      retryCalls,
      terminalClicks,
      messageCount: messages.length,
      kind: descriptor.kind,
    }),
  };

  return (
    <main
      className="t3-chat-column"
      style={{
        minHeight: "100vh",
        background: "var(--page)",
        color: "var(--ink)",
        padding: "16px",
        boxSizing: "border-box",
      }}
    >
      {messages.length > 0 ? (
        <div data-testid="recovered-messages" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {messages.map((m) => (
            <div key={m.id} className="bubble" data-testid="recovered-message-item">
              {m.text}
            </div>
          ))}
        </div>
      ) : (
        <ChatEmptyStateNotice
          descriptor={descriptor}
          loadingRevealed={true}
          loadingOlder={false}
          retryingEvents={retrying}
          retryBindLabel="重试关联"
          onRetryEvents={handleRetry}
          onRetryBind={() => {}}
          onSwitchToTerminal={() => setTerminalClicks((c) => c + 1)}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-chat-empty-error-harness",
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
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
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
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-chat-empty-cdp-"));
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
        "--mute-audio",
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
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk) => {
          stderr += String(chunk);
          const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.once("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
      });

      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
      if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No DevTools page target available");

      const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out connecting to Chrome CDP WebSocket")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Chrome CDP WebSocket error")); }, { once: true });
      });
      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      return session;
    } catch (err) {
      proc.kill("SIGKILL");
      fs.rmSync(userDataDir, { recursive: true, force: true });
      throw err;
    }
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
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

  async evalJson<T>(expr: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval failed: ${res.exceptionDetails.text || "exception"}`);
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    if (this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
          resolve();
        }, CHROME_CLOSE_GRACE_MS);
        this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    for (let i = 0; i < RM_MAX_RETRIES; i += 1) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, RM_RETRY_DELAY_MS));
      }
    }
  }
}

describe("ChatEmptyStateNotice real Headless Chrome Light & Dark acceptance", () => {
  test("renders timeout & cooldown recovery cards cleanly in Light + Dark across wide & narrow viewports and recovers on retry click", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available in environment");
      return;
    }

    const port = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      logLevel: "silent",
      server: { host: "127.0.0.1", port, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();
    const cdp = await HeadlessCdpSession.launch(chromeBin);

    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${HARNESS_HTML_PATH}` });

      await cdp.evalJson(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000;
        const tick = () => {
          if (document.querySelector('[data-testid="chat-empty-notice"]') && window.__CHAT_EMPTY_HARNESS__) {
            resolve(true);
            return;
          }
          if (Date.now() > deadline) { reject(new Error("Harness did not mount in time")); return; }
          setTimeout(tick, 30);
        };
        tick();
      })`);

      const verifyGeometry = async (label: string) => {
        const audit = await cdp.evalJson<{
          vw: number;
          vh: number;
          text: string;
          kind: string | null;
          cardRect: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null;
          buttons: Array<{
            testId: string;
            label: string;
            clipped: boolean;
            occluded: boolean;
            width: number;
            height: number;
          }>;
        }>(`(() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const notice = document.querySelector('[data-testid="chat-empty-notice"]');
          const rect = notice ? notice.getBoundingClientRect() : null;
          const btns = Array.from(document.querySelectorAll('[data-testid="chat-empty-notice"] button')).map((btn) => {
            const r = btn.getBoundingClientRect();
            const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
            const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            const occluded = !(hit && (hit === btn || btn.contains(hit)));
            const clipped = r.left < 0 || r.right > vw + 0.5 || r.top < 0 || r.bottom > vh + 0.5 || r.width <= 0 || r.height <= 0;
            return {
              testId: btn.getAttribute("data-testid") || "",
              label: (btn.textContent || "").trim(),
              clipped,
              occluded,
              width: r.width,
              height: r.height,
            };
          });
          return {
            vw,
            vh,
            text: (notice?.textContent || "").trim(),
            kind: notice?.getAttribute("data-empty-kind") || null,
            cardRect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
            buttons: btns,
          };
        })()`);

        assert.ok(audit.cardRect, `${label}: notice must render`);
        assert.ok(audit.cardRect.left >= 0 && audit.cardRect.right <= audit.vw + 0.5, `${label}: notice horizontally clipped`);
        assert.ok(audit.cardRect.top >= 0 && audit.cardRect.bottom <= audit.vh + 0.5, `${label}: notice vertically clipped`);
        assert.equal(EMOJI_RE.test(audit.text), false, `${label}: zero emojis allowed`);
        for (const btn of audit.buttons) {
          assert.equal(btn.clipped, false, `${label}: button ${btn.testId} clipped`);
          assert.equal(btn.occluded, false, `${label}: button ${btn.testId} occluded`);
        }
        return audit;
      };

      for (const theme of ["light", "dark"] as const) {
        await cdp.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);
        for (const vp of [
          { width: 1280, height: 800, label: "wide" },
          { width: 360, height: 760, label: "narrow" },
        ]) {
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: 1,
            mobile: false,
          });

          // 1. Timeout error state: never shows 暂无消息, shows 重试加载 + 查看终端.
          await cdp.evalJson(`window.__CHAT_EMPTY_HARNESS__.setScenario("timeout");`);
          const errAudit = await verifyGeometry(`${theme}/${vp.label}/timeout`);
          assert.equal(errAudit.kind, "events_error");
          assert.doesNotMatch(errAudit.text, /暂无消息/);
          assert.match(errAudit.text, /加载对话失败/);
          assert.ok(errAudit.buttons.some((b) => b.testId === "chat-empty-retry-btn" && b.label === "重试加载"));
          assert.ok(errAudit.buttons.some((b) => b.testId === "chat-empty-terminal-btn" && b.label === "查看终端"));

          // 2. Cooldown state: never shows 暂无消息, shows 立即重试 + 查看终端.
          await cdp.evalJson(`window.__CHAT_EMPTY_HARNESS__.setScenario("cooldown");`);
          const cdAudit = await verifyGeometry(`${theme}/${vp.label}/cooldown`);
          assert.equal(cdAudit.kind, "uniflo_cooldown");
          assert.doesNotMatch(cdAudit.text, /暂无消息/);
          assert.match(cdAudit.text, /冷却/);
          assert.ok(cdAudit.buttons.some((b) => b.testId === "chat-empty-retry-btn" && b.label === "立即重试"));
          assert.ok(cdAudit.buttons.some((b) => b.testId === "chat-empty-terminal-btn" && b.label === "查看终端"));
        }
      }

      // 3. Real click on 查看终端 invokes onSwitchToTerminal cleanly.
      await cdp.evalJson(`document.querySelector('[data-testid="chat-empty-terminal-btn"]').click();`);
      const afterTermClick = await cdp.evalJson<{ terminalClicks: number }>(`window.__CHAT_EMPTY_HARNESS__.getStats()`);
      assert.equal(afterTermClick.terminalClicks, 1);

      // 4. Real click on 立即重试 -> stays mounted in-place showing disabled「正在重试…」(0 white flash), then recovers messages!
      await cdp.evalJson(`
        window.__CHAT_EMPTY_HARNESS__.setScenario("cooldown");
        window.__CHAT_EMPTY_HARNESS__.setNextRetryOutcome("messages");
        window.__CHAT_EMPTY_HARNESS__.setHoldRetry(true);
      `);
      await cdp.evalJson(`document.querySelector('[data-testid="chat-empty-retry-btn"]').click();`);
      const midFlight = await cdp.evalJson<{ mounted: boolean; kind: string | null; btnDisabled: boolean; btnLabel: string }>(`(() => {
        const card = document.querySelector('[data-testid="chat-empty-notice"]');
        const btn = document.querySelector('[data-testid="chat-empty-retry-btn"]');
        return {
          mounted: Boolean(card),
          kind: card?.getAttribute("data-empty-kind") || null,
          btnDisabled: Boolean(btn?.disabled),
          btnLabel: (btn?.textContent || "").trim(),
        };
      })()`);
      assert.equal(midFlight.mounted, true, "recovery card must stay mounted in-place during retry (0 white flash)");
      assert.equal(midFlight.kind, "uniflo_cooldown");
      assert.equal(midFlight.btnDisabled, true, "retry button must be disabled while retrying");
      assert.equal(midFlight.btnLabel, "正在重试…");

      await cdp.evalJson(`window.__CHAT_EMPTY_HARNESS__.releaseRetry(); window.__CHAT_EMPTY_HARNESS__.setHoldRetry(false);`);
      const recovered = await cdp.evalJson<{ count: number; noticeGone: boolean; retryCalls: number }>(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const items = document.querySelectorAll('[data-testid="recovered-message-item"]');
          if (items.length === 2) {
            resolve({
              count: items.length,
              noticeGone: !document.querySelector('[data-testid="chat-empty-notice"]'),
              retryCalls: window.__CHAT_EMPTY_HARNESS__.getStats().retryCalls,
            });
            return;
          }
          if (Date.now() > deadline) { reject(new Error("Retry did not recover messages")); return; }
          setTimeout(tick, 20);
        };
        tick();
      })`);
      assert.equal(recovered.count, 2);
      assert.equal(recovered.noticeGone, true);
      assert.ok(recovered.retryCalls >= 1);

      // 4. Real click on 重试加载 when session is genuinely empty -> transitions cleanly to 暂无消息!
      await cdp.evalJson(`
        window.__CHAT_EMPTY_HARNESS__.setScenario("timeout");
        window.__CHAT_EMPTY_HARNESS__.setNextRetryOutcome("empty");
      `);
      await cdp.evalJson(`document.querySelector('[data-testid="chat-empty-retry-btn"]').click();`);
      const genuineEmpty = await cdp.evalJson<{ kind: string | null; text: string }>(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const el = document.querySelector('[data-testid="chat-empty-notice"]');
          if (el && el.getAttribute("data-empty-kind") === "empty") {
            resolve({ kind: el.getAttribute("data-empty-kind"), text: (el.textContent || "").trim() });
            return;
          }
          if (Date.now() > deadline) { reject(new Error("Did not settle to genuine empty")); return; }
          setTimeout(tick, 20);
        };
        tick();
      })`);
      assert.equal(genuineEmpty.kind, "empty");
      assert.equal(genuineEmpty.text, "暂无消息");

      assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      await cdp.close();
      await vite.close();
    }
  });
});
