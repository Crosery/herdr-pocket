import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  MONACO_POCKET_THEME_DARK,
  MONACO_POCKET_THEME_LIGHT,
  prewarmMonacoWorkersAndThemes,
  syncPocketMonacoThemes,
  type MonacoPrewarmEditorApi,
  type PocketThemeCssVars,
} from "../src/lib/monacoSetup.ts";
import {
  __resetMonacoPrewarmForTest,
  getPrewarmedMonacoBundleSync,
  MONACO_IDLE_CALLBACK_TIMEOUT_MS,
  MONACO_IDLE_PREWARM_DELAY_MS,
  MONACO_IDLE_PREWARM_MIN_VIEWPORT_WIDTH_PX,
  registerLoadedMonacoBundle,
  scheduleMonacoIdlePrewarm,
} from "../src/lib/monacoPrewarm.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const WARM_OPEN_LATENCY_BUDGET_MS = process.env.CI ? 750 : 250;
const AVERAGE_MODEL_SWAP_LATENCY_BUDGET_MS = process.env.CI ? 250 : 80;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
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
          path.join(
            root,
            entry,
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          ),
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

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];
  public readonly externalRequests: string[] = [];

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
      if (msg.method === "Network.requestWillBeSent") {
        const req = msg.params?.request as { url?: string } | undefined;
        const url = req?.url ?? "";
        if (
          url &&
          !/^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/|data:|blob:|about:|chrome-extension:|devtools:)/i.test(
            url,
          )
        ) {
          this.externalRequests.push(url);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-monaco-instant-cdp-"));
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
        "--disable-component-update",
        "--disable-sync",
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
        reject(new Error(`Chrome did not expose DevTools endpoint within ${CHROME_BOOT_TIMEOUT_MS}ms:\n${buf}`));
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
        reject(new Error(`Chrome exited early (${code}):\n${buf}`));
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
      throw new Error("Unable to locate DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const session = new HeadlessCdpSession(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("Network.enable");
    return session;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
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

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`Boolean(${predicateExpr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)})`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
      this.proc.unref?.();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, CHROME_CLOSE_GRACE_MS);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // ignore best-effort cleanup
    }
  }
}

function createMockMonacoApi(): {
  api: MonacoPrewarmEditorApi;
  defineThemeCalls: Array<{ name: string; background?: string }>;
  setThemeCalls: string[];
  createdModels: number;
  liveModels: number;
} {
  const state = {
    defineThemeCalls: [] as Array<{ name: string; background?: string }>,
    setThemeCalls: [] as string[],
    createdModels: 0,
    liveModels: 0,
  };
  const api: MonacoPrewarmEditorApi = {
    editor: {
      defineTheme(name, themeData) {
        state.defineThemeCalls.push({ name, background: themeData.colors?.["editor.background"] });
      },
      setTheme(name) {
        state.setThemeCalls.push(name);
      },
      createModel() {
        state.createdModels += 1;
        state.liveModels += 1;
        let disposed = false;
        return {
          dispose() {
            if (!disposed) {
              disposed = true;
              state.liveModels -= 1;
            }
          },
        };
      },
    },
  };
  return {
    api,
    get defineThemeCalls() {
      return state.defineThemeCalls;
    },
    get setThemeCalls() {
      return state.setThemeCalls;
    },
    get createdModels() {
      return state.createdModels;
    },
    get liveModels() {
      return state.liveModels;
    },
  };
}

describe("Track 3 (TICK-B8-3): Monaco instant warm open, palette-memoized themes, and zero-flash in-place model swap", () => {
  test("syncPocketMonacoThemes memoizes by full CSS palette signature per Monaco instance and prewarmMonacoWorkersAndThemes leaks 0 models", () => {
    const mockA = createMockMonacoApi();
    const lightWhite: PocketThemeCssVars = {
      surface: "#FFFFFF",
      surface2: "#F8F9FA",
      ink: "#111827",
      accentText: "#1D4ED8",
      synKeyword: "#1D4ED8",
    };
    const lightPink: PocketThemeCssVars = {
      surface: "#FFF6FA",
      surface2: "#FCEAF2",
      ink: "#23151E",
      accentText: "#DB2777",
      synKeyword: "#BE185D",
    };
    const darkPalette: PocketThemeCssVars = {
      surface: "#16171C",
      surface2: "#1E2027",
      ink: "#F4F4F5",
      accentText: "#93C5FD",
      synKeyword: "#93C5FD",
    };

    // 5 identical calls -> defineTheme runs strictly once per theme pair (2 calls), setTheme runs strictly once!
    for (let i = 0; i < 5; i += 1) {
      const themeName = syncPocketMonacoThemes(mockA.api, "light", lightWhite);
      assert.equal(themeName, MONACO_POCKET_THEME_LIGHT);
    }
    assert.equal(mockA.defineThemeCalls.length, 2, "5 identical calls must invoke defineTheme only once per theme pair");
    assert.deepEqual(mockA.setThemeCalls, [MONACO_POCKET_THEME_LIGHT], "5 identical calls must invoke setTheme only once");

    // Switching custom theme preset inside the SAME light scheme MUST re-define & re-apply immediately!
    syncPocketMonacoThemes(mockA.api, "light", lightPink);
    assert.equal(mockA.defineThemeCalls.length, 4, "Changing CSS palette tokens within light scheme must re-define themes");
    assert.equal(mockA.defineThemeCalls[2]?.background, "#FFF6FA");
    assert.equal(mockA.setThemeCalls.length, 2);

    // Switching scheme to dark -> re-defines with dark live tokens & sets pocket-dark; repeat 4 times -> 0 extra calls!
    for (let i = 0; i < 5; i += 1) {
      const themeName = syncPocketMonacoThemes(mockA.api, "dark", darkPalette);
      assert.equal(themeName, MONACO_POCKET_THEME_DARK);
    }
    assert.equal(mockA.defineThemeCalls.length, 6);
    assert.equal(mockA.defineThemeCalls[5]?.background, "#16171C");
    assert.equal(mockA.setThemeCalls.length, 3);
    assert.equal(mockA.setThemeCalls[2], MONACO_POCKET_THEME_DARK);

    // Fresh Monaco instance has isolated WeakMap memo cache
    const mockB = createMockMonacoApi();
    syncPocketMonacoThemes(mockB.api, "light", lightWhite);
    assert.equal(mockB.defineThemeCalls.length, 2, "Fresh Monaco instance must not share memo state with another instance");
    assert.equal(mockB.setThemeCalls.length, 1);

    // prewarmMonacoWorkersAndThemes is idempotent per instance and disposes its scratch model immediately (0 leaks)
    const mockPrewarm = createMockMonacoApi();
    prewarmMonacoWorkersAndThemes(mockPrewarm.api);
    prewarmMonacoWorkersAndThemes(mockPrewarm.api);
    assert.equal(mockPrewarm.createdModels, 1, "Scratch model warm-up must run only once per Monaco instance");
    assert.equal(mockPrewarm.liveModels, 0, "Scratch model must be disposed immediately in finally (0 leaks)");
    assert.equal(mockPrewarm.defineThemeCalls.length, 2);
  });

  test("monacoPrewarm semantic constants, sync bundle registration, and Node-safe idle scheduler guards", () => {
    assert.equal(MONACO_IDLE_PREWARM_DELAY_MS, 1_500);
    assert.equal(MONACO_IDLE_CALLBACK_TIMEOUT_MS, 4_000);
    assert.equal(MONACO_IDLE_PREWARM_MIN_VIEWPORT_WIDTH_PX, 860);

    __resetMonacoPrewarmForTest();
    assert.equal(getPrewarmedMonacoBundleSync(), null);

    // Safe no-op in headless Node without window/document
    const cancel = scheduleMonacoIdlePrewarm();
    assert.equal(typeof cancel, "function");
    cancel();

    const fakeBundle = {
      monaco: {} as never,
      syncPocketMonacoThemes: () => MONACO_POCKET_THEME_LIGHT,
    };
    registerLoadedMonacoBundle(fakeBundle);
    assert.equal(getPrewarmedMonacoBundleSync(), fakeBundle);

    __resetMonacoPrewarmForTest();
    assert.equal(getPrewarmedMonacoBundleSync(), null);
  });

  test("production dist/index.html (when built) never statically preloads vendor-monaco", () => {
    const distIndex = path.join(DESKTOP_ROOT, "dist/index.html");
    if (!fs.existsSync(distIndex)) return;
    const html = fs.readFileSync(distIndex, "utf8");
    assert.doesNotMatch(html, /vendor-monaco/i, "dist/index.html must never statically link or modulepreload vendor-monaco");
  });

  test("real Headless Chrome: warm open renders 0 frames of loading overlay (<250ms), 4-file swap reuses exact same .monaco-editor DOM (<80ms avg) with undo isolation & 0 false dirty, large-file & palette sync, unmount 0-leak", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/file-editor.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import {
        PocketMonacoEditor,
        type MonacoInitialCursor,
        type PocketMonacoEditorHandle,
      } from "./src/components/PocketMonacoEditor";
      import {
        getPrewarmedMonacoBundleSync,
        prewarmMonacoEngine,
      } from "./src/lib/monacoPrewarm";
      import {
        getLoadedMonacoEngineSync,
        isMonacoEngineLoaded,
      } from "./src/lib/monacoLoader";
      import type { CodeLanguage } from "./src/lib/syntaxHighlight";

      interface DemoFile {
        key: string;
        path: string;
        codeLang: CodeLanguage;
        value: string;
        initialCursor?: MonacoInitialCursor | null;
      }

      const DEMO_FILES: Record<string, DemoFile> = {
        alpha: {
          key: "demo:src/alpha.ts",
          path: "src/alpha.ts",
          codeLang: "ts",
          value: [
            "export interface AlphaItem {",
            "  id: string;",
            "  score: number;",
            "}",
            "export function sumAlpha(items: AlphaItem[]): number {",
            "  return items.reduce((acc, item) => acc + item.score, 0);",
            "}",
          ].join("\\n"),
        },
        config: {
          key: "demo:config/settings.json",
          path: "config/settings.json",
          codeLang: "json",
          value: JSON.stringify(
            {
              editor: { tabSize: 2, wordWrap: false },
              features: ["warm-open", "model-swap", "zero-flash"],
              version: "0.3.46-beta.8",
            },
            null,
            2,
          ),
        },
        theme: {
          key: "demo:styles/theme.css",
          path: "styles/theme.css",
          codeLang: "css",
          value: [
            ":root {",
            "  --surface: #ffffff;",
            "  --ink: #111827;",
            "}",
            ".card {",
            "  border-radius: 12px;",
            "  padding: 16px;",
            "}",
          ].join("\\n"),
        },
        guide: {
          key: "demo:docs/guide.md",
          path: "docs/guide.md",
          codeLang: "md",
          value: [
            "# Herdr Pocket Editor Guide",
            "",
            "- Instant warm open without loading splash",
            "- In-place model swap preserves editor instance",
            "- Isolated undo stack per file",
          ].join("\\n"),
          initialCursor: { lineNumber: 3, column: 5 },
        },
        large: {
          key: "demo:big/huge.log",
          path: "big/huge.log",
          codeLang: "plain",
          value: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\\n".repeat(35_000),
        },
        final: {
          key: "demo:src/final.ts",
          path: "src/final.ts",
          codeLang: "ts",
          value: "export const FINAL_OK = true;\\nconsole.log(FINAL_OK);\\n",
        },
      };

      let loadingOverlaySeenCount = 0;
      const scanLoadingPresence = () => {
        if (document.querySelector('[data-testid="pocket-monaco-loading"]')) {
          loadingOverlaySeenCount += 1;
        }
        const stageText = document.querySelector(".pocket-monaco-stage-wrap")?.textContent || "";
        if (stageText.includes("正在加载专业代码编辑器")) {
          loadingOverlaySeenCount += 1;
        }
      };
      const loadingObserver = new MutationObserver(() => {
        scanLoadingPresence();
      });
      loadingObserver.observe(document.body, { childList: true, subtree: true, characterData: true });

      function HarnessApp() {
        const [mounted, setMounted] = useState(false);
        const [activeFile, setActiveFile] = useState<DemoFile>(DEMO_FILES.alpha);
        const [draft, setDraft] = useState<string>(DEMO_FILES.alpha.value);
        const onChangeCountRef = useRef(0);
        const [docStats, setDocStats] = useState<{ lineCount: number; byteSize: number } | null>(null);
        const editorRef = useRef<PocketMonacoEditorHandle | null>(null);

        const api = {
          prewarm: async () => {
            const mod = await prewarmMonacoEngine();
            return {
              loaded: Boolean(mod),
              syncLoaded: isMonacoEngineLoaded(),
              syncRefMatches: getLoadedMonacoEngineSync() === mod,
              bundleReady: getPrewarmedMonacoBundleSync() !== null,
              modelsAfterPrewarm: mod ? mod.editor.getModels().length : -1,
              editorsAfterPrewarm: mod ? mod.editor.getEditors().length : -1,
            };
          },
          mountWarmAndMeasure: async () => {
            loadingOverlaySeenCount = 0;
            const mod = getLoadedMonacoEngineSync();
            let createCalls = 0;
            if (mod && !(window as any).__createSpyInstalled) {
              const origCreate = mod.editor.create.bind(mod.editor);
              (window as any).__monacoCreateCalls = 0;
              mod.editor.create = ((...args: Parameters<typeof origCreate>) => {
                (window as any).__monacoCreateCalls += 1;
                return origCreate(...args);
              }) as typeof mod.editor.create;
              (window as any).__createSpyInstalled = true;
            }
            const t0 = performance.now();
            setActiveFile(DEMO_FILES.alpha);
            setDraft(DEMO_FILES.alpha.value);
            setMounted(true);
            return await new Promise((resolve) => {
              const check = () => {
                scanLoadingPresence();
                const host = document.querySelector('[data-testid="pocket-monaco-editor"]');
                const editorDom = document.querySelector(".monaco-editor");
                const ed = editorRef.current?.getEditor();
                if (host?.getAttribute("data-monaco-ready") === "1" && editorDom && ed && ed.getModel()) {
                  const elapsedMs = performance.now() - t0;
                  (window as any).__initialEditorObj = ed;
                  (window as any).__initialEditorId = ed.getId();
                  (window as any).__initialContainerNode = ed.getContainerDomNode();
                  createCalls = (window as any).__monacoCreateCalls ?? 0;
                  resolve({
                    elapsedMs,
                    loadingOverlaySeenCount,
                    hasLoadingOverlayNow: Boolean(document.querySelector('[data-testid="pocket-monaco-loading"]')),
                    bodyHasLoadingText: (document.body.textContent || "").includes("正在加载专业代码编辑器"),
                    langAttr: host.getAttribute("data-monaco-lang"),
                    value: ed.getValue(),
                    lineCount: ed.getModel()!.getLineCount(),
                    modelCount: getLoadedMonacoEngineSync()?.editor.getModels().length ?? -1,
                    editorCount: getLoadedMonacoEngineSync()?.editor.getEditors().length ?? -1,
                    editorId: ed.getId(),
                    editorCreateCalls: createCalls,
                  });
                  return;
                }
                requestAnimationFrame(check);
              };
              requestAnimationFrame(check);
            });
          },
          editCurrentInMonaco: (prefix: string) => {
            const ed = editorRef.current?.getEditor();
            const model = ed?.getModel();
            if (!ed || !model) return false;
            ed.executeEdits("test-edit", [
              {
                range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
                text: prefix,
              },
            ]);
            return true;
          },
          getOnChangeCount: () => onChangeCountRef.current,
          swapToFileAndMeasure: async (id: keyof typeof DEMO_FILES) => {
            const target = DEMO_FILES[id];
            const prevChanges = onChangeCountRef.current;
            const t0 = performance.now();
            setActiveFile(target);
            setDraft(target.value);
            return await new Promise((resolve) => {
              const check = () => {
                scanLoadingPresence();
                const host = document.querySelector('[data-testid="pocket-monaco-editor"]');
                const editorDom = document.querySelector(".monaco-editor");
                const ed = editorRef.current?.getEditor();
                const model = ed?.getModel();
                if (model && model.getValue() === target.value && host?.getAttribute("data-monaco-ready") === "1") {
                  const elapsedMs = performance.now() - t0;
                  resolve({
                    id,
                    elapsedMs,
                    sameEditorInstance: ed === (window as any).__initialEditorObj,
                    sameEditorId: ed.getId() === (window as any).__initialEditorId,
                    sameContainerNode: ed.getContainerDomNode() === (window as any).__initialContainerNode,
                    editorCreateCalls: (window as any).__monacoCreateCalls ?? 0,
                    editorDomPresent: Boolean(editorDom),
                    loadingOverlaySeenCount,
                    langAttr: host.getAttribute("data-monaco-lang"),
                    modelLangId: model.getLanguageId(),
                    lineCount: model.getLineCount(),
                    largeAttr: host.getAttribute("data-monaco-large-file"),
                    largeBannerVisible: Boolean(document.querySelector('[data-testid="monaco-large-file-banner"]')),
                    minimapPressed: document.querySelector('[data-testid="monaco-status-minimap"]')?.getAttribute("aria-pressed"),
                    posText: (document.querySelector('[data-testid="monaco-status-position"]')?.textContent || "").trim(),
                    position: ed.getPosition(),
                    onChangeDelta: onChangeCountRef.current - prevChanges,
                    modelCount: getLoadedMonacoEngineSync()?.editor.getModels().length ?? -1,
                    editorCount: getLoadedMonacoEngineSync()?.editor.getEditors().length ?? -1,
                  });
                  return;
                }
                requestAnimationFrame(check);
              };
              requestAnimationFrame(check);
            });
          },
          swapSameFileLanguageOnly: async () => {
            const ed = editorRef.current?.getEditor();
            const prevModel = ed?.getModel();
            const prevEditorDom = ed?.getDomNode();
            const updated: DemoFile = {
              ...activeFile,
              path: "src/final.py",
              codeLang: "py",
            };
            setActiveFile(updated);
            return await new Promise((resolve) => {
              const check = () => {
                const host = document.querySelector('[data-testid="pocket-monaco-editor"]');
                const curEd = editorRef.current?.getEditor();
                const curModel = curEd?.getModel();
                if (host?.getAttribute("data-monaco-lang") === "python" && curModel?.getLanguageId() === "python") {
                  resolve({
                    sameEditorInstance: curEd === (window as any).__initialEditorObj,
                    sameContainerNode: curEd?.getContainerDomNode() === (window as any).__initialContainerNode,
                    sameEditorNode: curEd?.getDomNode() === prevEditorDom,
                    sameModelInstance: curModel === prevModel,
                    editorCreateCalls: (window as any).__monacoCreateCalls ?? 0,
                    modelLangId: curModel.getLanguageId(),
                    loadingOverlaySeenCount,
                  });
                  return;
                }
                requestAnimationFrame(check);
              };
              requestAnimationFrame(check);
            });
          },
          triggerUndoAndReadValue: () => {
            const ed = editorRef.current?.getEditor();
            if (!ed) return "";
            ed.trigger("test-undo", "undo", null);
            return ed.getValue();
          },
          getDocStats: () => docStats,
          triggerWordHighlightThenUnmountRace: async () => {
            const ed = editorRef.current?.getEditor();
            if (ed) {
              ed.focus();
              ed.setPosition({ lineNumber: 1, column: 10 });
            }
            // Unmount in the exact same turn right after WordHighlighter._run() queues createModelReference()
            setMounted(false);
            return await new Promise((resolve) => {
              requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                  const mod = getLoadedMonacoEngineSync();
                  resolve({
                    domEditorNodes: document.querySelectorAll(".monaco-editor").length,
                    modelCount: mod?.editor.getModels().length ?? -1,
                    editorCount: mod?.editor.getEditors().length ?? -1,
                    loadingOverlaySeenCount,
                  });
                });
              });
            });
          },
          unmountAndAudit: async () => {
            setMounted(false);
            return await new Promise((resolve) => {
              requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                  const mod = getLoadedMonacoEngineSync();
                  resolve({
                    domEditorNodes: document.querySelectorAll(".monaco-editor").length,
                    modelCount: mod?.editor.getModels().length ?? -1,
                    editorCount: mod?.editor.getEditors().length ?? -1,
                    loadingOverlaySeenCount,
                  });
                });
              });
            });
          },
        };
        (window as any).__instantHarness = api;

        return (
          <ToastProvider>
            <div style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", background: "var(--surface)" }}>
              {mounted ? (
                <PocketMonacoEditor
                  ref={editorRef}
                  fileKey={activeFile.key}
                  filePath={activeFile.path}
                  codeLang={activeFile.codeLang}
                  value={draft}
                  onChange={(nextVal) => {
                    onChangeCountRef.current += 1;
                    setDraft(nextVal);
                  }}
                  onSave={() => {}}
                  onRequestExit={() => {}}
                  onDocStatsChange={setDocStats}
                  initialCursor={activeFile.initialCursor ?? null}
                  dirty={false}
                  saving={false}
                  active={true}
                />
              ) : (
                <div data-testid="pre-mount-stage" style={{ padding: 16 }}>等待打开编辑器</div>
              )}
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__monaco_instant_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "monaco-instant-acceptance-harness",
      resolveId(id) {
        if (id === "/__monaco_instant_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__monaco_instant_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Monaco Instant Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__monaco_instant_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__monaco_instant_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(DESKTOP_ROOT, "node_modules", ".vite-test-monaco-instant-"));
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        hmr: false,
      },
      optimizeDeps: {
        noDiscovery: true,
        include: [
          "react",
          "react-dom",
          "react-dom/client",
          "react/jsx-runtime",
          "react/jsx-dev-runtime",
          "lucide-react",
          "@radix-ui/react-dialog",
          "@radix-ui/react-select",
          "@radix-ui/react-tooltip",
          "monaco-editor",
        ],
      },
      logLevel: "silent",
    });

    let cdp: HeadlessCdpSession | null = null;
    t.after(async () => {
      if (cdp) await cdp.close();
      await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await vite.listen();
    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1280, 820);
    await cdp.goto(`http://127.0.0.1:${port}/__monaco_instant_harness.html`);
    await cdp.waitFor("Boolean(window.__instantHarness)");

    // 1. Prewarm Monaco engine and verify 0 leaked models/editors before mount
    const prewarmRes = await cdp.evalJson<{
      loaded: boolean;
      syncLoaded: boolean;
      syncRefMatches: boolean;
      bundleReady: boolean;
      modelsAfterPrewarm: number;
      editorsAfterPrewarm: number;
    }>(`window.__instantHarness.prewarm()`);
    assert.equal(prewarmRes.loaded, true, "prewarmMonacoEngine() must resolve with Monaco module");
    assert.equal(prewarmRes.syncLoaded, true, "isMonacoEngineLoaded() must be true after prewarm");
    assert.equal(prewarmRes.syncRefMatches, true, "getLoadedMonacoEngineSync() must return cached module");
    assert.equal(prewarmRes.bundleReady, true, "getPrewarmedMonacoBundleSync() must be populated after prewarm");
    assert.equal(prewarmRes.modelsAfterPrewarm, 0, "Prewarm scratch model must be disposed (0 leaks)");
    assert.equal(prewarmRes.editorsAfterPrewarm, 0, "Prewarm must leave 0 editors mounted");

    // 2. Mount <PocketMonacoEditor> warm -> 0 frames loading overlay, interactive in < 250ms
    const warmMount = await cdp.evalJson<{
      elapsedMs: number;
      loadingOverlaySeenCount: number;
      hasLoadingOverlayNow: boolean;
      bodyHasLoadingText: boolean;
      langAttr: string | null;
      value: string;
      lineCount: number;
      modelCount: number;
      editorCount: number;
    }>(`window.__instantHarness.mountWarmAndMeasure()`);
    console.log(`[TICK-B8-3] Real Chrome warm open latency: ${warmMount.elapsedMs.toFixed(1)}ms`);
    assert.equal(warmMount.loadingOverlaySeenCount, 0, "Warm open MUST render 0 frames of loading overlay");
    assert.equal(warmMount.hasLoadingOverlayNow, false, "Loading overlay must not be present");
    assert.equal(warmMount.bodyHasLoadingText, false, "Loading text must never appear on warm open");
    assert.ok(
      warmMount.elapsedMs < WARM_OPEN_LATENCY_BUDGET_MS,
      `Warm open took ${warmMount.elapsedMs.toFixed(1)}ms, exceeding ${WARM_OPEN_LATENCY_BUDGET_MS}ms budget`,
    );
    assert.equal(warmMount.langAttr, "typescript");
    assert.equal(warmMount.lineCount, 7);
    assert.equal(warmMount.modelCount, 1);
    assert.equal(warmMount.editorCount, 1);

    // Edit alpha.ts so undo stack has real history before swapping
    const edited = await cdp.evalJson<boolean>(`window.__instantHarness.editCurrentInMonaco("// alpha-edit\\n")`);
    assert.equal(edited, true);
    await cdp.waitFor("window.__instantHarness.getOnChangeCount() >= 1");

    // 3. Swap across 4 distinct files (.json -> .css -> .md -> .ts) -> EXACT SAME .monaco-editor DOM node, 0 loading flash, 0 false dirty, < 80ms avg
    const swapPlan: Array<{
      id: "config" | "theme" | "guide" | "alpha";
      expectedLang: string;
      expectedLines: number;
      expectedLine?: number;
      expectedCol?: number;
    }> = [
      { id: "config", expectedLang: "json", expectedLines: 12, expectedLine: 1, expectedCol: 1 },
      { id: "theme", expectedLang: "css", expectedLines: 8, expectedLine: 1, expectedCol: 1 },
      { id: "guide", expectedLang: "markdown", expectedLines: 5, expectedLine: 3, expectedCol: 5 },
      { id: "alpha", expectedLang: "typescript", expectedLines: 7, expectedLine: 1, expectedCol: 1 },
    ];

    const swapLatencies: number[] = [];
    for (const step of swapPlan) {
      const res = await cdp.evalJson<{
        id: string;
        elapsedMs: number;
        sameEditorInstance: boolean;
        sameEditorId: boolean;
        sameContainerNode: boolean;
        editorCreateCalls: number;
        editorDomPresent: boolean;
        loadingOverlaySeenCount: number;
        langAttr: string | null;
        modelLangId: string;
        lineCount: number;
        posText: string;
        position: { lineNumber: number; column: number } | null;
        onChangeDelta: number;
        modelCount: number;
        editorCount: number;
      }>(`window.__instantHarness.swapToFileAndMeasure(${JSON.stringify(step.id)})`);

      swapLatencies.push(res.elapsedMs);
      assert.equal(res.sameEditorInstance, true, `Swap to ${step.id} MUST reuse the exact same IStandaloneCodeEditor instance`);
      assert.equal(res.sameEditorId, true, `Swap to ${step.id} MUST keep the exact same Monaco editor ID`);
      assert.equal(res.sameContainerNode, true, `Swap to ${step.id} MUST reuse the exact same Monaco container DOM node`);
      assert.equal(res.editorCreateCalls, 1, `Swap to ${step.id} MUST NOT call monaco.editor.create() again`);
      assert.equal(res.editorDomPresent, true, `Swap to ${step.id} must have .monaco-editor mounted`);
      assert.equal(res.loadingOverlaySeenCount, 0, `Swap to ${step.id} MUST NOT flash loading overlay`);
      assert.equal(res.langAttr, step.expectedLang, `Expected data-monaco-lang=${step.expectedLang} for ${step.id}`);
      assert.equal(res.modelLangId, step.expectedLang, `Expected model language=${step.expectedLang} for ${step.id}`);
      assert.equal(res.lineCount, step.expectedLines, `Expected lineCount=${step.expectedLines} for ${step.id}`);
      assert.equal(res.onChangeDelta, 0, `Swapping to ${step.id} MUST NOT fire false onChange dirty events`);
      assert.equal(res.modelCount, 1, `Expected strictly 1 live model after swapping to ${step.id}`);
      assert.equal(res.editorCount, 1, `Expected strictly 1 live editor after swapping to ${step.id}`);
      if (step.expectedLine && step.expectedCol) {
        assert.equal(res.position?.lineNumber, step.expectedLine, `Cursor line mismatch on ${step.id}`);
        assert.equal(res.position?.column, step.expectedCol, `Cursor column mismatch on ${step.id}`);
      }
    }

    const avgSwapMs = swapLatencies.reduce((a, b) => a + b, 0) / swapLatencies.length;
    console.log(
      `[TICK-B8-3] Real Chrome 4-file swap latencies: [${swapLatencies.map((n) => n.toFixed(1)).join(", ")}]ms (avg ${avgSwapMs.toFixed(1)}ms)`,
    );
    assert.ok(
      avgSwapMs < AVERAGE_MODEL_SWAP_LATENCY_BUDGET_MS,
      `Average model swap took ${avgSwapMs.toFixed(1)}ms, exceeding ${AVERAGE_MODEL_SWAP_LATENCY_BUDGET_MS}ms budget`,
    );

    // Undo on swapped file must NOT undo content from previous file's edit history
    const afterUndoVal = await cdp.evalJson<string>(`window.__instantHarness.triggerUndoAndReadValue()`);
    assert.equal(afterUndoVal.includes("// alpha-edit"), false, "Undo stack must be isolated across file swaps");

    // 4. Swap to > 2 MiB large file and back to small .ts file -> large-file options update dynamically on same editor instance
    const largeSwap = await cdp.evalJson<{
      sameEditorInstance: boolean;
      sameContainerNode: boolean;
      editorCreateCalls: number;
      loadingOverlaySeenCount: number;
      largeAttr: string | null;
      largeBannerVisible: boolean;
      minimapPressed: string | null;
      onChangeDelta: number;
      modelCount: number;
    }>(`window.__instantHarness.swapToFileAndMeasure("large")`);
    assert.equal(largeSwap.sameEditorInstance, true, "Large-file swap must reuse the exact same editor instance");
    assert.equal(largeSwap.sameContainerNode, true, "Large-file swap must reuse the exact same container DOM node");
    assert.equal(largeSwap.editorCreateCalls, 1, "Large-file swap must not recreate editor");
    assert.equal(largeSwap.loadingOverlaySeenCount, 0);
    assert.equal(largeSwap.largeAttr, "1");
    assert.equal(largeSwap.largeBannerVisible, true);
    assert.equal(largeSwap.minimapPressed, "false", "Large-file protection must disable minimap on swap");
    assert.equal(largeSwap.onChangeDelta, 0);
    assert.equal(largeSwap.modelCount, 1);

    const backToSmall = await cdp.evalJson<{
      sameEditorInstance: boolean;
      sameContainerNode: boolean;
      editorCreateCalls: number;
      largeAttr: string | null;
      largeBannerVisible: boolean;
      minimapPressed: string | null;
      modelCount: number;
    }>(`window.__instantHarness.swapToFileAndMeasure("final")`);
    assert.equal(backToSmall.sameEditorInstance, true);
    assert.equal(backToSmall.sameContainerNode, true);
    assert.equal(backToSmall.editorCreateCalls, 1);
    assert.equal(backToSmall.largeAttr, "0");
    assert.equal(backToSmall.largeBannerVisible, false);
    assert.equal(backToSmall.minimapPressed, "true", "Returning to normal file must re-enable minimap");
    assert.equal(backToSmall.modelCount, 1);

    // 5. Same-fileKey language change updates model language in-place via setModelLanguage (reusing same model & .monaco-editor DOM!)
    const langOnly = await cdp.evalJson<{
      sameEditorInstance: boolean;
      sameContainerNode: boolean;
      sameEditorNode: boolean;
      sameModelInstance: boolean;
      editorCreateCalls: number;
      modelLangId: string;
      loadingOverlaySeenCount: number;
    }>(`window.__instantHarness.swapSameFileLanguageOnly()`);
    assert.equal(langOnly.sameEditorInstance, true);
    assert.equal(langOnly.sameContainerNode, true);
    assert.equal(langOnly.sameEditorNode, true, "Same-fileKey language update keeps exact .monaco-editor view DOM node");
    assert.equal(langOnly.sameModelInstance, true, "Same-fileKey language update must call setModelLanguage in-place");
    assert.equal(langOnly.editorCreateCalls, 1);
    assert.equal(langOnly.modelLangId, "python");
    assert.equal(langOnly.loadingOverlaySeenCount, 0);

    // 6. Custom light CSS palette change & Dark theme switch immediately update Monaco editor background
    await cdp.evalJson(`document.documentElement.style.setProperty("--surface", "#FFF0F6")`);
    await cdp.waitFor(`getComputedStyle(document.querySelector(".monaco-editor")).backgroundColor === "rgb(255, 240, 246)"`);
    await cdp.evalJson(`(() => {
      document.documentElement.style.removeProperty("--surface");
      document.documentElement.setAttribute("data-theme", "dark");
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="pocket-monaco-editor"]')?.getAttribute("data-monaco-theme") === "pocket-dark"`);
    const darkBg = await cdp.evalJson<string>(`getComputedStyle(document.querySelector(".monaco-editor")).backgroundColor`);
    assert.notEqual(darkBg, "rgb(255, 240, 246)", "Switching to dark theme must update Monaco background");
    assert.notEqual(darkBg, "rgb(255, 255, 255)", "Dark theme background must not stay white");

    // 7. Unmount immediately after triggering WordHighlighter cursor query (regression for Monaco Model-not-found race)
    // and assert 0 DOM nodes, 0 leaked models/editors, 0 loading frames, and 0 uncaught page errors
    const afterUnmount = await cdp.evalJson<{
      domEditorNodes: number;
      modelCount: number;
      editorCount: number;
      loadingOverlaySeenCount: number;
    }>(`window.__instantHarness.triggerWordHighlightThenUnmountRace()`);
    assert.equal(afterUnmount.domEditorNodes, 0, "Expected 0 .monaco-editor DOM nodes after unmount");
    assert.equal(afterUnmount.modelCount, 0, "Expected 0 leaked Monaco models after unmount");
    assert.equal(afterUnmount.editorCount, 0, "Expected 0 leaked Monaco editors after unmount");
    assert.equal(afterUnmount.loadingOverlaySeenCount, 0, "Loading overlay must have appeared 0 times across entire run");
    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
    assert.deepEqual(cdp.externalRequests, [], `Unexpected external network requests: ${cdp.externalRequests.join("; ")}`);
  });
});
