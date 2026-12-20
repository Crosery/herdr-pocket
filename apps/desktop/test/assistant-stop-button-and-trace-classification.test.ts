import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import type { ToolStep } from "../src/lib/chatFold.ts";
import {
  buildAssistantActivityGroupRow,
  inferAssistantStepToolMeta,
} from "../src/lib/assistantExecProgress.ts";
import {
  classifyToolStepAction,
  classifyTraceEntry,
} from "../src/lib/compactTraceMode.ts";
import {
  applyAssistantState,
  assistantStore,
  sendToAssistant,
  stopAssistantTurn,
} from "../src/lib/assistant.ts";
import {
  assistantDriverStore,
  clearAgentDriverThread,
  sendViaAgentDriver,
  stopAgentDriverTurn,
} from "../src/lib/assistantDriver.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_ROOT = path.resolve(DESKTOP_ROOT, "../mobile");

function makeTool(
  id: string,
  name: string,
  category: ToolStep["category"],
  summary: string,
  input: Record<string, unknown> = {},
): ToolStep {
  return {
    id,
    callId: `call-${id}`,
    name,
    category,
    summary,
    input,
    running: false,
    isError: false,
    ts: 1_700_000_000_000,
  };
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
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

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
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
      if (msg.method === "Runtime.consoleAPICalled") {
        const type = msg.params?.type;
        if (type === "error") {
          const args = Array.isArray(msg.params?.args) ? msg.params.args : [];
          const text = args
            .map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : ""))
            .join(" ");
          // Open-source headless Chromium on Linux CI lacks proprietary H.264 codecs; avatar <video>
          // intentionally falls back to animated WebP on error. Keep all other console errors fatal.
          if (text.trim() !== "[app.resource] failed to load <video>") {
            this.consoleErrors.push(text || "console.error");
          }
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageExceptions.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-stop-btn-cdp-"));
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
          20_000,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, 40);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => {
          finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
        });
      });

      let pageWs: string | undefined;
      const listDeadline = Date.now() + 8_000;
      while (Date.now() < listDeadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(2_000),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until DevTools HTTP endpoint accepts connections
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(pageWs, "no CDP page target available");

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
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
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

  async waitFor(expression: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expression})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, readyState: document.readyState, rootLen: document.querySelector("#root")?.innerHTML.length ?? -1, buttons: Array.from(document.querySelectorAll("button")).map((b) => (b.textContent || "").trim()).slice(0, 12), text: (document.body?.innerText || "").slice(0, 300) })`,
    ).catch((e) => String(e));
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for: ${expression}\nDIAG: ${diag}\nCONSOLE_ERRORS: ${JSON.stringify(this.consoleErrors)}\nPAGE_EXCEPTIONS: ${JSON.stringify(this.pageExceptions)}`,
    );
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

describe("Assistant Stop button (Desktop & Mobile) and strict compactTraceMode classification", () => {
  test("compactTraceMode classifies action-chain strictly by structured tool name, NEVER by grep/bash command arguments", () => {
    // 1. Runaway bash/grep searching for "run_action_chain" MUST NOT be labeled "行动链执行"
    const bashGrepStep = makeTool(
      "t-bash-grep",
      "bash",
      "run",
      '执行命令 · grep -rl "run_action_chain" /workspace/demo',
      { command: 'grep -rl "run_action_chain" /workspace/demo' },
    );
    assert.deepEqual(classifyToolStepAction(bashGrepStep), {
      iconKind: "shell",
      verb: "运行命令",
    });

    const runCmdGrepStep = makeTool(
      "t-runcmd-grep",
      "run_command",
      "run",
      'grep -rl "run_action_chain" .',
      { command: 'grep -rl "run_action_chain" .' },
    );
    assert.deepEqual(classifyToolStepAction(runCmdGrepStep), {
      iconKind: "shell",
      verb: "运行命令",
    });

    const grepSearchStep = makeTool(
      "t-grep",
      "grep",
      "search",
      '搜索代码 · run_action_chain 行动链',
      { pattern: "run_action_chain" },
    );
    assert.deepEqual(classifyToolStepAction(grepSearchStep), {
      iconKind: "search",
      verb: "搜索代码",
    });

    const readActionChainFile = makeTool(
      "t-read-ac",
      "read_file",
      "read",
      "读取文件 · action_chain_docs.md",
      { path: "action_chain_docs.md" },
    );
    assert.deepEqual(classifyToolStepAction(readActionChainFile), {
      iconKind: "read",
      verb: "读取文件",
    });

    // 2. Real structured action chain tool names MUST still classify as "行动链执行"
    for (const realToolName of ["run_action_chain", "actionChain", "actionChain.run", "action_chain"]) {
      const realStep = makeTool(`t-${realToolName}`, realToolName, "other", "执行行动链（3 步）");
      assert.deepEqual(classifyToolStepAction(realStep), {
        iconKind: "click",
        verb: "行动链执行",
      });
    }

    // 3. End-to-end AssistantItem -> buildAssistantActivityGroupRow -> classifyTraceEntry
    const traceSteps: AssistantTraceStep[] = [
      {
        id: "acp_1",
        title: '执行命令 · grep -rl "run_action_chain" /workspace/demo',
        kind: "command",
        status: "done",
        durationMs: 120,
      },
      {
        id: "relay_2",
        title: "执行行动链（3 步）",
        kind: "tool",
        status: "done",
        durationMs: 240,
      },
    ];
    assert.deepEqual(
      inferAssistantStepToolMeta(traceSteps[0]!.title, traceSteps[0]!.kind),
      { name: "run_command", category: "run" },
    );
    assert.deepEqual(
      inferAssistantStepToolMeta(traceSteps[1]!.title, traceSteps[1]!.kind),
      { name: "run_action_chain", category: "other" },
    );

    const item: AssistantItem = {
      id: "asst_trace_1",
      ts: 1_700_000_005_000,
      role: "assistant",
      text: "查完了。",
      traceSteps,
      streaming: false,
    };
    const row = buildAssistantActivityGroupRow(item, {
      isTurnActive: false,
      busyLabel: null,
      startedAt: 1_700_000_000_000,
    });
    const classified = row.entries.map(classifyTraceEntry);
    assert.equal(classified[0]?.verb, "运行命令");
    assert.notEqual(classified[0]?.verb, "行动链执行");
    assert.equal(classified[1]?.verb, "行动链执行");
  });

  test("stopAssistantTurn dispatches POST /v1/assistant/stop to Relay and clears busy immediately in mock and real server modes", async (t) => {
    const prevSettings = settingsStore.get();
    t.after(() => {
      settingsStore.set(prevSettings);
      mockApi.clearAssistant();
    });

    // 1. Mock mode
    settingsStore.set({ ...prevSettings, server: DEMO_URL });
    mockApi.say("实时巡检家里的电脑与当前浏览器页面");
    assistantStore.set({ ...assistantStore.get(), busy: true, busyLabel: "正在执行…" });
    const mockRes = await stopAssistantTurn();
    assert.equal(mockRes.ok, true);
    assert.equal(mockRes.stopped, true);
    assert.equal(assistantStore.get().busy, false);

    // 2. Real local HTTP server verifying exact POST /v1/assistant/stop request
    let stopHits = 0;
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/assistant/stop") {
        stopHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, stopped: true, hadActiveTurn: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${addr.port}` });
    assistantStore.set({ ...assistantStore.get(), busy: true, busyLabel: "正在思考…" });
    const httpRes = await stopAssistantTurn();
    assert.equal(stopHits, 1, "stopAssistantTurn must POST /v1/assistant/stop");
    assert.equal(httpRes.ok, true);
    assert.equal(httpRes.stopped, true);
    assert.equal(assistantStore.get().busy, false);
  });

  test("Mobile assistant wires stopAssistantTurn and renders danger Stop IconTile + steer SendPill while busy", () => {
    const mobileLib = fs.readFileSync(path.join(MOBILE_ROOT, "src/lib/assistant.ts"), "utf8");
    const mobileScreen = fs.readFileSync(path.join(MOBILE_ROOT, "src/app/(tabs)/index.tsx"), "utf8");
    const mobileIcons = fs.readFileSync(path.join(MOBILE_ROOT, "src/components/icons.tsx"), "utf8");

    assert.match(mobileLib, /export async function stopAssistantTurn\(/);
    assert.match(mobileLib, /\/v1\/assistant\/stop/);
    assert.match(mobileIcons, /\|\s*"stop"/);
    assert.match(mobileScreen, /stopAssistantTurn/);
    assert.match(mobileScreen, /icon="stop"/);
    assert.match(mobileScreen, /tone="danger"/);
    assert.match(mobileScreen, /a11y="停止当前回复"/);
    assert.match(mobileScreen, /a11y="发送并切换指令"/);
  });

  test("Real Headless Chrome (Light + Dark): Assistant Stop button is red, zero-clipped, hit-testable, pairs side-by-side with Send/Steer, and stops live turn on click", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const ephemeralPort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
          return;
        }
        const { port } = addr;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-stop-cache-"));
    const { createServer } = await import("vite");
    const vite = await createServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: ephemeralPort, strictPort: true },
    });
    await vite.listen();
    const resolvedUrl = vite.resolvedUrls?.local?.[0];
    assert.ok(resolvedUrl, "Vite server must expose a local URL");

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    t.after(async () => {
      await browser.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    });
    await browser.setViewport(1280, 800);

    for (const theme of ["light", "dark"] as const) {
      browser.consoleErrors.length = 0;
      browser.pageExceptions.length = 0;

      await browser.navigate("about:blank");
      // Seed demo://local session + theme preference BEFORE React mounts via addScriptToEvaluateOnNewDocument
      // so tutorial overlay never boots and pagehide prefs flushing cannot reset tutorialStatus back to 0.
      const added = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          if (location.protocol !== "about:") {
            try {
              localStorage.clear();
              sessionStorage.clear();
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "demo-viewer",
                deviceName: "Demo Mac",
              }));
              localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                theme: ${JSON.stringify(theme)},
                onboarding: "done",
                tutorialStatus: 2,
                lastServer: "demo://local",
              }));
              localStorage.setItem("herdr-pocket.demo-lifecycle-v1", JSON.stringify({
                onboardingCompleted: true,
                onboardingCompletedAt: Date.now(),
                assistantStageMode: "assistant",
              }));
              localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
                "demo://local": { status: "completed", version: 99, updatedAt: Date.now() },
              }));
            } catch {}
          }
        `,
      })) as { identifier?: string };
      try {
        await browser.navigate(`${resolvedUrl}?qa-theme=${theme}`);
        await browser.waitFor(`document.readyState === "complete" && document.querySelector("#root")`);
      } finally {
        if (added?.identifier) {
          await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier }).catch(() => {});
        }
      }

      // Open the Personal Assistant view if DesktopShell landed on the agent workspace
      await browser.waitFor(
        `document.querySelector('[data-testid="assistant-quick-task-btn"]') !== null || Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "助理")`,
        15_000,
      );
      await browser.eval(`(() => {
        if (!document.querySelector('[data-testid="assistant-quick-task-btn"]')) {
          const asstBtn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "助理");
          if (asstBtn) asstBtn.click();
        }
      })()`);
      await browser.waitFor(`document.querySelector('[data-testid="assistant-quick-task-btn"]') !== null`, 15_000);
      await browser.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);

      // Send the live in-flight demo prompt inside AssistantView so real AssistantView enters busy === true
      await browser.eval(`(() => {
        const quickBtn = document.querySelector('[data-testid="assistant-quick-task-btn"]');
        const composerRoot = quickBtn.closest('.composer-card, .asst-composer, .composer-shell') || quickBtn.parentElement.parentElement.parentElement;
        const ta = composerRoot.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '实时巡检家里的电脑与当前浏览器页面');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await browser.waitFor(`document.querySelector('[data-testid="assistant-send-btn"]') !== null`, 5_000);
      await browser.eval(`document.querySelector('[data-testid="assistant-send-btn"]').click()`);

      // 1. Assert red Stop button mounts while busy === true, strictly inside viewport, zero occlusion
      await browser.waitFor(`document.querySelector('[data-testid="assistant-stop-btn"]') !== null`, 5_000);
      const stopCheck = await browser.eval<{
        ariaLabel: string | null;
        rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        viewport: { width: number; height: number };
        bg: string;
        hitSelf: boolean;
        hitSummary: string;
      }>(`(() => {
        const btn = document.querySelector('[data-testid="assistant-stop-btn"]');
        const r = btn.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          ariaLabel: btn.getAttribute('aria-label'),
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          bg: getComputedStyle(btn).backgroundColor,
          hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
          hitSummary: hit ? hit.tagName + '.' + String(hit.className || '') + ' ' + hit.outerHTML.slice(0, 160) : 'null',
        };
      })()`);

      assert.equal(stopCheck.ariaLabel, "停止当前回复", `[${theme}] stop button aria-label mismatch`);
      assert.ok(stopCheck.rect.width >= 28 && stopCheck.rect.height >= 28, `[${theme}] stop button too small: ${JSON.stringify(stopCheck.rect)}`);
      assert.ok(
        stopCheck.rect.left >= 0 &&
          stopCheck.rect.top >= 0 &&
          stopCheck.rect.right <= stopCheck.viewport.width &&
          stopCheck.rect.bottom <= stopCheck.viewport.height,
        `[${theme}] stop button clipped outside viewport: ${JSON.stringify(stopCheck)}`,
      );
      assert.equal(stopCheck.hitSelf, true, `[${theme}] elementFromPoint occluded stop button by: ${stopCheck.hitSummary} (rect=${JSON.stringify(stopCheck.rect)})`);
      const rgbMatch = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(stopCheck.bg);
      assert.ok(rgbMatch, `[${theme}] unexpected backgroundColor: ${stopCheck.bg}`);
      const [r, g, b] = [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
      assert.ok(r > 180 && r > g * 1.5 && r > b * 1.3, `[${theme}] stop button must be clearly red, got ${stopCheck.bg}`);

      // 2. While busy === true, type a steer message and assert BOTH Send/Steer AND Stop buttons appear side-by-side cleanly!
      await browser.eval(`(() => {
        const quickBtn = document.querySelector('[data-testid="assistant-quick-task-btn"]');
        const composerRoot = quickBtn.closest('.composer-card, .asst-composer, .composer-shell') || quickBtn.parentElement.parentElement.parentElement;
        const ta = composerRoot.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '我让你用AI浏览器去玩');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await browser.waitFor(
        `document.querySelector('[data-testid="assistant-send-btn"]') !== null && document.querySelector('[data-testid="assistant-stop-btn"]') !== null`,
        5_000,
      );
      const pairCheck = await browser.eval<{
        sendRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        stopRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        sendHit: boolean;
        stopHit: boolean;
        viewport: { width: number; height: number };
      }>(`(() => {
        const sendBtn = document.querySelector('[data-testid="assistant-send-btn"]');
        const stopBtn = document.querySelector('[data-testid="assistant-stop-btn"]');
        const sr = sendBtn.getBoundingClientRect();
        const tr = stopBtn.getBoundingClientRect();
        const sHit = document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2);
        const tHit = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
        return {
          sendRect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
          stopRect: { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom, width: tr.width, height: tr.height },
          sendHit: Boolean(sHit && (sHit === sendBtn || sendBtn.contains(sHit))),
          stopHit: Boolean(tHit && (tHit === stopBtn || stopBtn.contains(tHit))),
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      })()`);

      assert.equal(pairCheck.sendHit, true, `[${theme}] Send/Steer button occluded while busy`);
      assert.equal(pairCheck.stopHit, true, `[${theme}] Stop button occluded alongside Send/Steer`);
      assert.ok(
        pairCheck.sendRect.right <= pairCheck.stopRect.left + 1,
        `[${theme}] Send and Stop buttons must sit side-by-side without overlap: send=${JSON.stringify(pairCheck.sendRect)} stop=${JSON.stringify(pairCheck.stopRect)}`,
      );
      assert.ok(
        pairCheck.stopRect.right <= pairCheck.viewport.width && pairCheck.sendRect.left >= 0,
        `[${theme}] Side-by-side buttons clipped outside viewport`,
      );

      // 3. Click the Stop button and verify real state transition: busy clears, Stop button disappears, draft settles cleanly!
      await browser.eval(`document.querySelector('[data-testid="assistant-stop-btn"]').click()`);
      await browser.waitFor(`document.querySelector('[data-testid="assistant-stop-btn"]') === null`, 5_000);
      const settledText = await browser.eval<string>(`document.body.innerText`);
      assert.match(settledText, /已停止当前回复/, `[${theme}] Stopped turn must settle with clean non-hung confirmation text`);

      assert.deepEqual(browser.pageExceptions, [], `[${theme}] Expected zero uncaught page exceptions`);
      assert.deepEqual(browser.consoleErrors, [], `[${theme}] Expected zero console errors`);
    }
  });

  test("P1 #7: compactTraceMode NEVER misclassifies shell commands mentioning computer_act / OpenCU / 操作桌面 as 操控桌面", () => {
    const shellCases: Array<[string, string]> = [
      ["bash", 'grep -rl "computer_act" /workspace/demo'],
      ["run_command", 'rg "OpenCU" apps/hostd/src'],
      ["shell", 'echo "桌面操控测试"'],
      ["exec", 'cat docs/操作桌面.md'],
    ];
    for (const [toolName, summary] of shellCases) {
      assert.deepEqual(
        classifyToolStepAction(makeTool(`sh-${toolName}`, toolName, "run", summary, { command: summary })),
        { iconKind: "shell", verb: "运行命令" },
        `${toolName} with "${summary}" must classify as 运行命令, NOT 操控桌面`,
      );
    }

    assert.deepEqual(
      classifyToolStepAction(makeTool("grep-ws", "grep", "search", 'web_search 关键词', { pattern: "web_search" })),
      { iconKind: "search", verb: "搜索代码" },
    );

    // Real computer_act and web_search tools still retain exact semantic verbs
    assert.deepEqual(
      classifyToolStepAction(makeTool("real-cu", "computer_act", "other", "操作桌面 · Finder")),
      { iconKind: "click", verb: "操控桌面" },
    );
    assert.deepEqual(
      classifyToolStepAction(makeTool("real-ws", "web_search", "search", "联网搜索 · TypeScript")),
      { iconKind: "search", verb: "联网搜索" },
    );
  });

  test("P1 #5: stopAssistantTurn clears pendingOptimisticSends so interleaved snapshots & late-settling sendToAssistant NEVER re-lock busy=true", async () => {
    const prevServer = settingsStore.get().server;
    const prevFetch = globalThis.fetch;
    settingsStore.set({ server: "https://pocket.example.com" });
    assistantStore.set({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });

    let resolveSendFetch: ((res: Response) => void) | null = null;
    let rejectSendFetch: ((err: Error) => void) | null = null;
    const seenUrls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/assistant/messages")) {
        return await new Promise<Response>((resolve, reject) => {
          resolveSendFetch = resolve;
          rejectSendFetch = reject;
        });
      }
      if (url.endsWith("/v1/assistant/stop")) {
        return new Response(JSON.stringify({ ok: true, stopped: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // Case A: POST in-flight -> click Stop -> interleaved GET snapshot -> late POST resolves -> busy MUST stay false!
      const sendP1 = sendToAssistant("请帮我查日志");
      assert.equal(assistantStore.get().busy, true, "Optimistic send sets busy=true");

      const stopRes1 = await stopAssistantTurn();
      assert.equal(stopRes1.ok, true);
      assert.equal(assistantStore.get().busy, false, "stopAssistantTurn clears busy immediately");

      // Interleaved GET /v1/assistant snapshot with busy=false must NOT flip busy back to true via stale pendingOptimisticSends!
      applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        reminders: [],
        settings: { confirm: "never" },
      });
      assert.equal(assistantStore.get().busy, false, "Cleared pendingOptimisticSends must not re-assert busy=true on snapshot");

      // Now let the pre-stop POST resolve late
      resolveSendFetch!(
        new Response(
          JSON.stringify({
            item: { id: "u-canon-1", ts: Date.now(), role: "user", text: "请帮我查日志", via: "text" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await sendP1;
      assert.equal(assistantStore.get().busy, false, "Late-resolving pre-stop sendToAssistant MUST NOT flip busy back to true");

      // Case B: POST in-flight -> click Stop -> late POST rejects -> busy stays false & optimistic bubble removed
      const sendP2 = sendToAssistant("第二条会失败");
      assert.equal(assistantStore.get().busy, true);
      await stopAssistantTurn();
      assert.equal(assistantStore.get().busy, false);
      rejectSendFetch!(new Error("network aborted"));
      await assert.rejects(() => sendP2, /连不上|network aborted/);
      assert.equal(assistantStore.get().busy, false);
      assert.equal(
        assistantStore.get().items.some((x) => x.text === "第二条会失败"),
        false,
        "Rejected pre-stop optimistic item must be cleaned up",
      );
    } finally {
      globalThis.fetch = prevFetch;
      settingsStore.set({ server: prevServer });
    }
  });

  test("P1 #6: stopAgentDriverTurn interrupts bound terminal agent (terminal.interrupt), settles streaming drv-a-* draft, and AssistantView Stop routes agent mode cleanly", async () => {
    const prevServer = settingsStore.get().server;
    const prevFetch = globalThis.fetch;
    settingsStore.set({ server: "https://pocket.example.com" });
    clearAgentDriverThread();

    const rpcCalls: Array<{ to: string; method: string; params: unknown }> = [];
    const fetchUrls: string[] = [];
    let resolveOpMsg: ((v: unknown) => void) | null = null;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const mockRpcCall = (async (to: string, method: string, params: unknown) => {
      rpcCalls.push({ to, method, params });
      if (method === "agent.operatorMessage") {
        return await new Promise((resolve) => {
          resolveOpMsg = resolve;
        });
      }
      if (method === "terminal.interrupt") {
        return { ok: true };
      }
      return { ok: true };
    }) as unknown as Parameters<typeof stopAgentDriverTurn>[1] extends { rpcCallImpl?: infer F } ? NonNullable<F> : never;

    const targetAgent = {
      key: "dev-mac/hc:agent-9",
      deviceId: "dev-mac",
      title: "构建终端",
      localId: "agent-9",
      harness: "claude-code",
    };

    try {
      const sendPromise = sendViaAgentDriver("跑完整测试", targetAgent, { rpcCallImpl: mockRpcCall });
      assert.equal(assistantDriverStore.get().busy, true);
      assert.equal(
        assistantDriverStore.get().messages.some((m) => m.id.startsWith("drv-a-") && m.streaming === true),
        true,
        "Streaming drv-a-* draft must exist while agent driver send is active",
      );

      const stopRes = await stopAgentDriverTurn(targetAgent, { rpcCallImpl: mockRpcCall });
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);
      assert.equal(assistantDriverStore.get().busy, false, "stopAgentDriverTurn must clear driver busy immediately");

      const draftAfterStop = assistantDriverStore.get().messages.find((m) => m.id.startsWith("drv-a-"));
      assert.ok(draftAfterStop);
      assert.equal(draftAfterStop.streaming, false, "Streaming drv-a-* draft must be settled");
      assert.match(draftAfterStop.text, /已停止当前回复/);
      assert.equal(
        draftAfterStop.traceSteps?.some((s) => s.status === "running"),
        false,
        "No trace step may remain running after stopAgentDriverTurn",
      );

      const interruptReq = rpcCalls.find((r) => r.method === "terminal.interrupt");
      assert.ok(interruptReq, "stopAgentDriverTurn must dispatch terminal.interrupt RPC to bound agent");
      assert.equal(interruptReq.to, targetAgent.deviceId);
      assert.deepEqual(interruptReq.params, { agent: targetAgent.key });
      assert.equal(
        fetchUrls.some((u) => u.includes("/v1/assistant/stop")),
        false,
        "stopAgentDriverTurn must NOT call /v1/assistant/stop",
      );

      // Late resolution of the superseded agent.operatorMessage RPC must NOT overwrite the stopped draft or flip busy!
      resolveOpMsg!({ ok: true });
      await sendPromise;
      assert.equal(assistantDriverStore.get().busy, false);
      assert.match(
        assistantDriverStore.get().messages.find((m) => m.id.startsWith("drv-a-"))?.text ?? "",
        /已停止当前回复/,
      );

      // Source contract check: AssistantView Stop button wires driverMode==="agent" -> stopAgentDriverTurn
      const viewSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
      assert.match(viewSrc, /if\s*\(\s*driverMode\s*===\s*"agent"\s*\)\s*\{[\s\S]{0,240}stopAgentDriverTurn\s*\(\s*effectiveDriverAgent\s*\)/);
      assert.match(viewSrc, /if\s*\(\s*relayBusy\s*\)\s*\{[\s\S]{0,120}stopAssistantTurn\s*\(\s*\)/);
    } finally {
      clearAgentDriverThread();
      globalThis.fetch = prevFetch;
      settingsStore.set({ server: prevServer });
    }
  });
});
