import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs, { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { formatEffortLabel, type AcpHarnessInfoView, type AssistantConfigView } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const CODEBUDDY_LIVE_MODELS = [
  { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", description: "x0.11 credits", isDefault: true, thinkingLevels: ["low", "high", "max"] },
  { id: "minimax-m4", label: "MiniMax-M4", description: "x0.35 credits", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "glm-5.4", label: "GLM-5.4", description: "x0.69 credits", thinkingLevels: ["low", "high", "max"] },
  { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro", description: "x0.51 credits", thinkingLevels: ["low", "medium", "high", "xhigh"] },
  { id: "step-5", label: "Step-5", description: "x0.33 credits", thinkingLevels: ["low", "medium", "high"] },
  { id: "hy4std", label: "Hy4", description: "x0.29 credits", thinkingLevels: ["high"] },
];

const WORKBUDDY_LIVE_MODELS = [
  { id: "custom-local:claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
  { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", thinkingLevels: ["low", "high", "max"] },
  { id: "minimax-m4", label: "MiniMax-M4", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "custom-local:mox/codex-auto-review", label: "codex-auto-review", reasoning: false, thinkingLevels: [] },
];

const CLAUDE_LIVE_MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high", "max"] },
];

const TEST_HARNESSES: AcpHarnessInfoView[] = [
  {
    id: "codebuddy",
    label: "CodeBuddy",
    command: "codebuddy",
    args: ["--acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    supportsEffort: true,
    models: CODEBUDDY_LIVE_MODELS,
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    command: "codebuddy",
    args: ["--acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    supportsEffort: true,
    models: WORKBUDDY_LIVE_MODELS,
  },
  {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    args: ["(builtin-acp)"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    supportsEffort: true,
    models: CLAUDE_LIVE_MODELS,
  },
];

function makeApiConfig(model: string, effort?: string): AssistantConfigView {
  return {
    rev: 1,
    name: "小羊",
    providers: [
      {
        id: "custom",
        label: "自建网关",
        protocol: "openai",
        baseUrl: "https://llm.example.com/v1",
        key: { set: true, hint: "a1b2", from: "server" },
        from: "server",
      },
    ],
    models: [{ provider: "custom", model, ...(effort ? { effort } : {}) }],
    voice: { provider: null, key: { set: false, hint: null, from: null } },
    executionMode: "model",
    acp: {
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      fallbacks: [],
      fallbackToModel: true,
      permissionMode: "auto",
    },
    edited: false,
    warnings: [],
  };
}

function findHeadlessChromeBinary(): string | null {
  const explicit = process.env.CHROME_PATH || process.env.CHROME_BIN;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = homedir();
  const playwrightRoots = [
    join(home, "Library/Caches/ms-playwright"),
    join(home, ".cache/ms-playwright"),
  ];
  for (const root of playwrightRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root).sort().reverse()) {
      const candidates = entry.startsWith("chromium_headless_shell-")
        ? [
            join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
            join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
            join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
          ]
        : entry.startsWith("chromium-")
          ? [
              join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
              join(root, entry, "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
              join(root, entry, "chrome-linux/chrome"),
            ]
          : [];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to bind ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function launchChromeCdp(chromeBin: string): Promise<{
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  errors: string[];
  close: () => Promise<void>;
}> {
  const profileDir = mkdtempSync(join(tmpdir(), "hp-thinking-chrome-"));
  const isHeadlessShell = path.basename(chromeBin).includes("headless-shell");
  const child: ChildProcess = spawn(
    chromeBin,
    [
      isHeadlessShell ? "--headless" : "--headless=new",
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-extensions",
      "--disable-dev-shm-usage",
      "--window-size=1280,820",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1200);
  });

  const devToolsFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + 12_000;
  let port = 0;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) {
      throw new Error(`Headless Chrome exited early (${child.exitCode ?? child.signalCode}): ${stderrTail}`);
    }
    if (fs.existsSync(devToolsFile)) {
      const lines = readFileSync(devToolsFile, "utf8").trim().split(/\r?\n/);
      const parsed = Number(lines[0]);
      if (Number.isInteger(parsed) && parsed > 0) {
        port = parsed;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!port) {
    child.kill("SIGKILL");
    rmSync(profileDir, { recursive: true, force: true });
    throw new Error(`Timed out waiting for Headless Chrome DevToolsActivePort: ${stderrTail}`);
  }

  let pageWsUrl = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) {
        pageWsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // retry until DevTools HTTP is ready
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!pageWsUrl) {
    child.kill("SIGKILL");
    rmSync(profileDir, { recursive: true, force: true });
    throw new Error("Timed out locating Chrome page WebSocket target");
  }

  const ws = new WebSocket(pageWsUrl);
  await new Promise<void>((ok, fail) => {
    ws.addEventListener("open", () => ok(), { once: true });
    ws.addEventListener("error", () => fail(new Error("CDP WebSocket failed to connect")), { once: true });
  });

  let seq = 0;
  const pending = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: Error) => void }>();
  const errors: string[] = [];

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    if (typeof msg.id === "number") {
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
      if (msg.error) slot.fail(new Error(msg.error.message || "CDP error"));
      else slot.ok(msg.result ?? {});
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const details = (msg.params?.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string } };
      errors.push(`pageerror: ${details.exception?.description || details.text || "unknown"}`);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      const args = Array.isArray(msg.params.args)
        ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
            .map((a) => String(a.value ?? a.description ?? ""))
            .join(" ")
        : "";
      errors.push(`console.error: ${args}`);
    }
  });

  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`CDP timeout on ${method}`));
      }, 15_000);
      pending.set(id, {
        ok: (v) => {
          clearTimeout(timer);
          ok(v);
        },
        fail: (e) => {
          clearTimeout(timer);
          fail(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");

  const close = async () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGTERM");
      await new Promise<void>((ok) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          ok();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(t);
          ok();
        });
      });
    }
    rmSync(profileDir, { recursive: true, force: true });
  };

  return { send, errors, close };
}

describe("Cloud HTTP API thinking effort + browsed non-active harness effort slider (SSR + Real Headless Chrome Light/Dark)", () => {
  test("SSR contract: cloud HTTP API GPT-6.1 Terra exposes effort slider, non-reasoning gpt-4o-mini hides it, and browsed non-active CodeBuddy shows real [low, high, max] slider", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");

    // 1. Cloud HTTP API reasoning model (GPT-6.1 Terra) with onSelectHttpEffort shows slider
    const gpt6Html = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        cfg: makeApiConfig("gpt-6.1-terra", "high"),
        harnesses: TEST_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
        onSelectHttpEffort: () => {},
      }),
    );
    assert.ok(gpt6Html.includes('data-testid="effort-slider-track"'), "GPT-6.1 Terra must render effort slider on api-models pane");
    for (const lvl of ["low", "medium", "high", "xhigh"]) {
      assert.ok(gpt6Html.includes(`data-testid="ump-effort-${lvl}"`), `GPT-6.1 Terra must expose ${lvl} stop`);
    }

    // 2. Non-reasoning HTTP API model (gpt-4o-mini) hides slider cleanly
    const miniHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        cfg: makeApiConfig("gpt-4o-mini"),
        harnesses: TEST_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
        onSelectHttpEffort: () => {},
      }),
    );
    assert.equal(miniHtml.includes('data-testid="effort-slider-track"'), false, "gpt-4o-mini must hide effort slider");
    assert.ok(miniHtml.includes("当前模型不支持调节思考强度"));

    // 3. Browsing non-active CodeBuddy pane (while active mode is HTTP API model) shows live [low, high, max] slider
    const browsedCbCfg = makeApiConfig("gpt-6.1-terra");
    browsedCbCfg.acp = {
      harness: "codebuddy",
      model: "",
      effort: "",
      fallbacks: [],
      fallbackToModel: true,
      permissionMode: "auto",
    };
    const browsedCbHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: browsedCbCfg,
        harnesses: TEST_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
        onSelectHttpEffort: () => {},
      }),
    );
    assert.ok(browsedCbHtml.includes('data-testid="effort-slider-track"'), "browsed non-active CodeBuddy must show live effort slider");
    assert.ok(browsedCbHtml.includes('data-testid="ump-effort-low"'));
    assert.ok(browsedCbHtml.includes('data-testid="ump-effort-high"'));
    assert.ok(browsedCbHtml.includes('data-testid="ump-effort-max"'));
    assert.equal(browsedCbHtml.includes('data-testid="ump-effort-medium"'), false);
  });

  test("Real Headless Chrome (Light & Dark): AssistantView GPT-6.1 Terra capsule + popover effort slider + browsed non-active CodeBuddy/Claude 1-click switch + non-reasoning hide + zero clipping/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No local Chrome/Chromium binary available for real-browser test");
      return;
    }

    const { createServer: createViteServer } = await import("vite");
    const port = await reserveEphemeralPort();
    const viteCacheDir = mkdtempSync(join(tmpdir(), "hp-vite-thinking-cache-"));

    const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Thinking Effort QA Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/__thinking_qa_entry__.tsx"></script>
  </body>
</html>`;

    const HARNESS_ENTRY_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import { AssistantView } from "/src/views/AssistantView";
import { AssistantUnifiedModelPopover } from "/src/components/AssistantUnifiedModelPopover";
import { ToastProvider } from "/src/components/PocketUI";
import { DEMO_URL, mockApi } from "/src/lib/mock";
import { settingsStore } from "/src/lib/store";
import { assistantConfigStore } from "/src/lib/assistant";

const HARNESSES = ${JSON.stringify(TEST_HARNESSES)};

// Hydrate demo://local mode with GPT-6.1 Terra as active cloud HTTP API model
settingsStore.set({ server: DEMO_URL });
const demoCfg = mockApi.configView();
assistantConfigStore.set({ config: demoCfg, loaded: true, loading: false });

function QaHarnessApp() {
  const [popCfg, setPopCfg] = useState(() => ({
    rev: 1,
    name: "小羊",
    providers: [
      { id: "custom", label: "自建网关", protocol: "openai" as const, baseUrl: "https://llm.example.com/v1", key: { set: true, hint: "a1b2", from: "server" as const }, from: "server" as const },
    ],
    models: [
      { provider: "custom", model: "gpt-6.1-terra" },
      { provider: "custom", model: "gpt-4o-mini" },
    ],
    voice: { provider: null, key: { set: false, hint: null, from: null } },
    executionMode: "model" as const,
    acp: {
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      fallbacks: [],
      fallbackToModel: true,
      permissionMode: "auto" as const,
    },
    edited: false,
    warnings: [],
  }));
  const [events, setEvents] = useState<Array<Record<string, unknown>>>([]);

  (window as unknown as Record<string, unknown>).__qaState = () => ({
    assistantCfg: assistantConfigStore.get().config,
    popCfg,
    events,
  });
  (window as unknown as Record<string, unknown>).__setPopNonReasoning = () => {
    setPopCfg((prev) => ({
      ...prev,
      executionMode: "model",
      models: [{ provider: "custom", model: "gpt-4o-mini" }],
    }));
  };
  (window as unknown as Record<string, unknown>).__setTheme = (theme: "light" | "dark") => {
    document.documentElement.dataset.theme = theme;
  };

  return (
    <ToastProvider>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 420px", gap: 16, padding: 16, height: "100vh", boxSizing: "border-box", background: "var(--bg)" }}>
        <div data-testid="qa-assistant-pane" style={{ position: "relative", minWidth: 0, height: "100%", overflow: "hidden", border: "1px solid var(--divider)", borderRadius: 14 }}>
          <AssistantView onOpenAgent={() => {}} fullStage />
        </div>
        <div data-testid="qa-popover-pane" style={{ display: "flex", flexDirection: "column", justifyContent: "flex-start", minWidth: 0 }}>
          <AssistantUnifiedModelPopover
            cfg={popCfg}
            harnesses={HARNESSES}
            driverMode="model"
            activeAgentKey={null}
            onSelectAcp={(harnessId, modelId, effort) => {
              setEvents((prev) => [...prev, { type: "selectAcp", harnessId, modelId: modelId ?? null, effort: effort ?? null }]);
              setPopCfg((prev) => ({
                ...prev,
                executionMode: "acp",
                acp: {
                  ...prev.acp,
                  harness: harnessId,
                  ...(modelId ? { model: modelId } : { model: undefined }),
                  ...(effort ? { effort } : { effort: undefined }),
                },
              }));
            }}
            onSelectEffort={(effort) => {
              setEvents((prev) => [...prev, { type: "selectEffort", effort: effort ?? null }]);
              setPopCfg((prev) => ({
                ...prev,
                acp: { ...prev.acp, ...(effort ? { effort } : { effort: undefined }) },
              }));
            }}
            onSelectHttpModel={(ref) => {
              setEvents((prev) => [...prev, { type: "selectHttpModel", ref: ref ?? null }]);
              if (!ref) return;
              setPopCfg((prev) => ({
                ...prev,
                executionMode: "model",
                models: [ref, ...prev.models.filter((m) => !(m.provider === ref.provider && m.model === ref.model))],
              }));
            }}
            onSelectHttpEffort={(effort, ref) => {
              setEvents((prev) => [...prev, { type: "selectHttpEffort", effort: effort ?? null, ref: ref ?? null }]);
              setPopCfg((prev) => {
                const target = ref ?? prev.models[0];
                if (!target) return prev;
                const updated = { provider: target.provider, model: target.model, ...(effort ? { effort } : {}) };
                return {
                  ...prev,
                  executionMode: "model",
                  models: [updated, ...prev.models.filter((m) => !(m.provider === target.provider && m.model === target.model))],
                };
              });
            }}
            testId="qa-standalone-popover"
          />
        </div>
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<QaHarnessApp />);
`;

    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        hmr: false,
      },
      plugins: [
        {
          name: "thinking-qa-virtual-harness",
          configureServer(srv) {
            srv.middlewares.use((req, res, next) => {
              if (req.url === "/__thinking_qa__.html") {
                res.statusCode = 200;
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(HARNESS_HTML);
                return;
              }
              next();
            });
          },
          resolveId(id) {
            if (id === "/src/__thinking_qa_entry__.tsx") return path.join(DESKTOP_ROOT, "src/__thinking_qa_entry__.tsx");
            return null;
          },
          load(id) {
            if (id === path.join(DESKTOP_ROOT, "src/__thinking_qa_entry__.tsx")) return HARNESS_ENTRY_TSX;
            return null;
          },
        },
      ],
    });

    await vite.listen();
    const browser = await launchChromeCdp(chromeBin);

    const evalJs = async <T = unknown>(expression: string): Promise<T> => {
      const res = await browser.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const d = res.exceptionDetails as { text?: string; exception?: { description?: string } };
        throw new Error(`Browser eval failed: ${d.exception?.description || d.text}`);
      }
      return (res.result as { value: T }).value;
    };

    const waitForSelector = async (selector: string, timeoutMs = 10_000): Promise<void> => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const found = await evalJs<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for selector: ${selector}; errors=${JSON.stringify(browser.errors)}`);
    };

    const clickAndAuditSelector = async (selector: string): Promise<void> => {
      await waitForSelector(selector);
      const box = await evalJs<{
        ok: boolean;
        reason?: string;
        left: number;
        right: number;
        top: number;
        bottom: number;
        width: number;
        height: number;
      }>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, reason: "missing", left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
        el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return { ok: false, reason: "zero-size", left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) {
          return { ok: false, reason: "clipped", left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        }
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || (!el.contains(hit) && !hit.contains(el))) {
          return { ok: false, reason: "occluded by " + (hit?.tagName || "null") + "." + (hit?.className || ""), left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        }
        el.click();
        return { ok: true, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      })()`);
      assert.equal(box.ok, true, `Control ${selector} failed geometry/hit-test: ${JSON.stringify(box)}`);
    };

    try {
      await browser.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 820,
        deviceScaleFactor: 1,
        mobile: false,
      });

      for (const theme of ["light", "dark"] as const) {
        await browser.send("Page.navigate", { url: `http://127.0.0.1:${port}/__thinking_qa__.html` });
        await waitForSelector('[data-testid="qa-standalone-popover"]');
        await waitForSelector('[data-testid="assistant-driver-switcher"]');
        await evalJs(`window.__setTheme(${JSON.stringify(theme)})`);
        await new Promise((r) => setTimeout(r, 80));

        // --- (A) Cloud HTTP API GPT-6.1 Terra in AssistantView ---
        const driverText = await evalJs<string>(
          `document.querySelector('[data-testid="assistant-driver-switcher"]')?.textContent?.trim() || ""`,
        );
        assert.ok(driverText.includes("GPT-6.1 Terra"), `[${theme}] AssistantView must show GPT-6.1 Terra, got "${driverText}"`);

        // Bottom thinking effort capsule MUST be visible and clickable for GPT-6.1 Terra
        await clickAndAuditSelector('[data-testid="assistant-effort-switcher"]');
        await waitForSelector('[data-testid="assistant-effort-popover"] .effort-slider-stop');

        // Click the xhigh stop inside AssistantView's standalone effort popover
        const expectedXhighLabel = formatEffortLabel("xhigh", true);
        await evalJs(`(() => {
          const btns = [...document.querySelectorAll('[data-testid="assistant-effort-popover"] .effort-slider-stop')];
          const xhighBtn = btns.find((b) => b.textContent?.trim() === ${JSON.stringify(expectedXhighLabel)});
          if (!xhighBtn) throw new Error("Missing " + ${JSON.stringify(expectedXhighLabel)} + " stop in assistant-effort-popover; got " + JSON.stringify(btns.map((b) => b.textContent?.trim())));
          xhighBtn.click();
        })()`);
        await new Promise((r) => setTimeout(r, 120));

        const capsuleAfterClick = await evalJs<string>(
          `document.querySelector('[data-testid="assistant-effort-switcher"]')?.textContent?.trim() || ""`,
        );
        assert.equal(capsuleAfterClick, expectedXhighLabel, `[${theme}] GPT-6.1 Terra effort capsule must update to ${expectedXhighLabel}`);

        const persistedHttpEffort = await evalJs<string | undefined>(
          `window.__qaState().assistantCfg?.models?.[0]?.effort`,
        );
        assert.equal(persistedHttpEffort, "xhigh", `[${theme}] AssistantView must persist GPT-6.1 Terra effort="xhigh"`);

        // Open AssistantView unified popover and verify API models pane also exposes clickable effort slider
        await clickAndAuditSelector('[data-testid="assistant-driver-switcher"]');
        await waitForSelector('[data-testid="composer-unified-model-popover"] [data-testid="ump-effort-high"]');
        await clickAndAuditSelector('[data-testid="composer-unified-model-popover"] [data-testid="ump-effort-high"]');
        await new Promise((r) => setTimeout(r, 120));
        const effortAfterPopover = await evalJs<string | undefined>(
          `window.__qaState().assistantCfg?.models?.[0]?.effort`,
        );
        assert.equal(effortAfterPopover, "high", `[${theme}] Popover effort click must persist effort="high" for GPT-6.1 Terra`);

        // --- (B) Standalone Popover: Cloud HTTP API slider -> Browsed Non-Active CodeBuddy -> Browsed Non-Active Claude -> Non-reasoning hide ---
        // B1. API models pane starts with GPT-6.1 Terra and clickable effort slider
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="ump-effort-xhigh"]');
        await new Promise((r) => setTimeout(r, 60));

        // B2. Click NON-ACTIVE CodeBuddy tab in the left rail (while active mode is HTTP API!)
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="assistant-driver-acp-codebuddy"]');
        await waitForSelector('[data-testid="qa-standalone-popover"] [data-testid="effort-slider-track"]');
        const cbStops = await evalJs<string[]>(
          `[...document.querySelectorAll('[data-testid="qa-standalone-popover"] [data-testid^="ump-effort-"]')].map((el) => el.getAttribute("data-testid"))`,
        );
        assert.deepEqual(
          cbStops,
          ["ump-effort-low", "ump-effort-high", "ump-effort-max"],
          `[${theme}] Browsed non-active CodeBuddy must immediately render exact [low, high, max] stops`,
        );

        // Clicking an effort stop on browsed non-active CodeBuddy performs 1-click switch to CodeBuddy + model + effort!
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="ump-effort-max"]');
        await new Promise((r) => setTimeout(r, 60));

        // B3. Click NON-ACTIVE Claude tab (while CodeBuddy is now active!) -> live 5-stop slider -> 1-click switch!
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="assistant-driver-acp-claude"]');
        await waitForSelector('[data-testid="qa-standalone-popover"] [data-testid="ump-effort-xhigh"]');
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="ump-effort-xhigh"]');
        await new Promise((r) => setTimeout(r, 60));

        const recordedEvents = await evalJs<Array<Record<string, unknown>>>(`window.__qaState().events`);
        assert.ok(
          recordedEvents.some(
            (e) => e.type === "selectHttpEffort" && e.effort === "xhigh" && (e.ref as { model?: string })?.model === "gpt-6.1-terra",
          ),
          `[${theme}] must emit selectHttpEffort("xhigh", GPT-6.1 Terra): ${JSON.stringify(recordedEvents)}`,
        );
        assert.ok(
          recordedEvents.some(
            (e) => e.type === "selectAcp" && e.harnessId === "codebuddy" && e.modelId === "deepseek-v4.1-flash" && e.effort === "max",
          ),
          `[${theme}] browsing non-active CodeBuddy + clicking max must emit 1-click selectAcp("codebuddy", "deepseek-v4.1-flash", "max"): ${JSON.stringify(recordedEvents)}`,
        );
        assert.ok(
          recordedEvents.some(
            (e) => e.type === "selectAcp" && e.harnessId === "claude" && e.modelId === "claude-opus-5-5" && e.effort === "xhigh",
          ),
          `[${theme}] browsing non-active Claude + clicking xhigh must emit 1-click selectAcp("claude", "claude-opus-5-5", "xhigh"): ${JSON.stringify(recordedEvents)}`,
        );

        // --- (C) Genuinely non-reasoning model hides slider cleanly ---
        await evalJs(`window.__setPopNonReasoning()`);
        await clickAndAuditSelector('[data-testid="qa-standalone-popover"] [data-testid="assistant-driver-api-pane-btn"]');
        await new Promise((r) => setTimeout(r, 80));
        const nonReasoningCheck = await evalJs<{ hasSlider: boolean; hintText: string }>(`(() => {
          const root = document.querySelector('[data-testid="qa-standalone-popover"]');
          return {
            hasSlider: Boolean(root?.querySelector('[data-testid="effort-slider-track"]')),
            hintText: root?.querySelector('[data-testid="ump-effort-unsupported-hint"]')?.textContent?.trim() || "",
          };
        })()`);
        assert.equal(nonReasoningCheck.hasSlider, false, `[${theme}] gpt-4o-mini must hide effort slider`);
        assert.equal(nonReasoningCheck.hintText, "当前模型不支持调节思考强度");
      }

      assert.deepEqual(browser.errors, [], `Headless Chrome encountered zero console/page errors: ${browser.errors.join(" | ")}`);
    } finally {
      await browser.close();
      await vite.close();
      rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
