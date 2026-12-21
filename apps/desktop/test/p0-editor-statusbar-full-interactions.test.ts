/**
 * Permanent unit + real Headless Chrome CDP acceptance suite for v0.3.46-beta.2 Track 4:
 *   - Interactive code editor status bar (Go to Line, Indent width/convert/re-detect,
 *     EOL LF<->CRLF conversion, Encoding auto-detect / reopen / dirty confirm / save-with-encoding,
 *     Language switcher)
 *   - Default edit mode convergence (no distracting "退出编辑" on clean normal code files;
 *     keeps "放弃修改" when dirty and [预览 | 编辑] on Markdown/HTML)
 *   - Zero native <select>/<input type="checkbox">/window.prompt/window.confirm
 *   - Light & Dark themes, wide/medium/narrow viewports, 0 clipping & 0 occlusion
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
import react from "@vitejs/plugin-react";
import ts from "typescript";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class Terminal {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  convertLeadingIndentationToSpaces,
  convertLeadingIndentationToTabs,
} = await import("../src/components/PocketMonacoEditor.tsx");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 50;
const CHROME_CLOSE_GRACE_MS = 1_500;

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

class HeadlessCdpSession {
  private proc: ChildProcess;
  private exitPromise: Promise<void>;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, exitPromise: Promise<void>, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.exitPromise = exitPromise;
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-editor-statusbar-cdp-"));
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

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
    });

    const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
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
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await exitPromise;
      throw new Error("Unable to locate DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const session = new HeadlessCdpSession(proc, exitPromise, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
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
    const domPreview = await this.evalJson<string>(`(document.body?.innerText || '').slice(0, 500)`).catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)}, body=${JSON.stringify(domPreview)})`,
    );
  }

  async pressKey(key: string, code: string, vk: number): Promise<void> {
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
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
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, CHROME_CLOSE_GRACE_MS);
    await this.exitPromise;
    clearTimeout(killTimer);
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch {
      // ignore best-effort cleanup
    }
  }
}

describe("P0 Editor Status Bar: Go-to-Line, Indent, EOL, Encoding Reopen/Save, Language, and Default Edit Convergence", () => {
  test("pure indentation converters transform leading tabs/spaces deterministically without altering inline text", () => {
    const tabSource = "\tconst a = 1;\n\t\tconst b = 'a\\tb';\n\t  mixed();\nplain();\n";
    assert.equal(
      convertLeadingIndentationToSpaces(tabSource, 4),
      "    const a = 1;\n        const b = 'a\\tb';\n      mixed();\nplain();\n",
    );
    assert.equal(
      convertLeadingIndentationToSpaces("\tconst x = 1;\n  \tnested();\n", 2),
      "  const x = 1;\n    nested();\n",
    );

    const spaceSource = "    const a = 1;\n        const b = 'keep  spaces';\n      sixSpaces();\nplain();\n";
    assert.equal(
      convertLeadingIndentationToTabs(spaceSource, 4),
      "\tconst a = 1;\n\t\tconst b = 'keep  spaces';\n\t  sixSpaces();\nplain();\n",
    );
    assert.equal(
      convertLeadingIndentationToTabs("  a();\n    b();\n", 2),
      "\ta();\n\t\tb();\n",
    );
  });

  test("real Headless Chrome CDP: all 5 status bar interactions, GB18030/UTF-8-BOM/UTF-16LE roundtrip, default edit convergence, Light/Dark 0-clip & 0-occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/file-editor.css";
      import "./src/styles/code-viewer.css";
      import type { Agent } from "@herdr-pocket/protocol";
      import { ToastProvider } from "./src/components/PocketUI";
      import { FileViewer } from "./src/views/WorkbenchView";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { DEMO_URL, mockApi } from "./src/lib/mock";
      import { loadMonacoEngine } from "./src/lib/monacoLoader";

      settingsStore.set({ server: DEMO_URL });

      const DEMO_AGENT: Agent = {
        key: "dev-mac/hc:t1",
        deviceId: "dev-mac",
        source: "hc",
        localId: "t1",
        harness: "codex",
        title: "Demo Agent",
        cwd: "~/work/demo-app",
        status: "idle",
        isShell: false,
        updatedAt: Date.now(),
      };

      liveStore.set((prev) => ({
        ...prev,
        hasSnapshot: true,
        devices: {
          ...prev.devices,
          "dev-mac": {
            id: "dev-mac",
            name: "Demo Mac",
            kind: "host",
            online: true,
            lastSeen: Date.now(),
          },
        },
        agents: {
          ...prev.agents,
          "dev-mac": [DEMO_AGENT],
        },
      }));

      const INDENT_4_SOURCE = [
        "export function compute(items: number[]): number {",
        "    let total = 0;",
        "    for (const item of items) {",
        "        if (item > 0) {",
        "            total += item;",
        "        }",
        "    }",
        "    return total;",
        "}",
        "// line 10 target",
        "// line 11",
        "// line 12",
      ].join("\\n") + "\\n";

      const GBK_SOURCE = [
        "// 简体中文 GB18030 自动识别测试",
        "export const greeting = '你好世界，编码切换无损保存';",
        "export function showTitle(): string {",
        "  return greeting;",
        "}",
      ].join("\\n") + "\\n";

      const MD_SOURCE = "# 文档标题\\n\\n保留清晰预览与编辑切换。\\n";

      const seedReady = Promise.all([
        mockApi.call("dev-mac", "files.write", {
          agent: DEMO_AGENT.key,
          path: "src/indent-4.ts",
          content: INDENT_4_SOURCE,
          encoding: "utf-8",
          force: true,
        }),
        mockApi.call("dev-mac", "files.write", {
          agent: DEMO_AGENT.key,
          path: "src/gbk-demo.ts",
          content: GBK_SOURCE,
          encoding: "gb18030",
          force: true,
        }),
        mockApi.call("dev-mac", "files.write", {
          agent: DEMO_AGENT.key,
          path: "docs/statusbar-note.md",
          content: MD_SOURCE,
          encoding: "utf-8",
          force: true,
        }),
      ]);

      function HarnessApp() {
        const [seeded, setSeeded] = useState(false);
        const [filePath, setFilePath] = useState<string>("src/indent-4.ts");
        const [fileTitle, setFileTitle] = useState<string>("indent-4.ts");

        useEffect(() => {
          void seedReady.then(() => setSeeded(true));
        }, []);

        useEffect(() => {
          (window as any).__statusBarHarness = {
            openFile: (p: string, title?: string) => {
              setFilePath(p);
              setFileTitle(title || p.split("/").pop() || p);
            },
            setTheme: (theme: "light" | "dark") => {
              document.documentElement.setAttribute("data-theme", theme);
            },
            readMockFile: (p: string, encoding?: string) =>
              mockApi.call("dev-mac", "files.read", {
                agent: DEMO_AGENT.key,
                path: p,
                ...(encoding ? { encoding } : {}),
              }),
            mutateMockFileExternally: (p: string, content: string, encoding?: string) =>
              mockApi.call("dev-mac", "files.write", {
                agent: DEMO_AGENT.key,
                path: p,
                content,
                ...(encoding ? { encoding } : {}),
                force: true,
              }),
            getActiveModelState: async () => {
              const monaco = await loadMonacoEngine();
              const eds = monaco.editor.getEditors();
              const ed = eds[eds.length - 1];
              const model = ed?.getModel();
              if (!ed || !model) return null;
              return {
                value: model.getValue(),
                eol: model.getEOL(),
                lineNumber: ed.getPosition()?.lineNumber ?? 0,
                column: ed.getPosition()?.column ?? 0,
                insertSpaces: model.getOptions().insertSpaces,
                tabSize: model.getOptions().tabSize,
                languageId: model.getLanguageId(),
              };
            },
            appendLineInEditor: async (line: string) => {
              const monaco = await loadMonacoEngine();
              const eds = monaco.editor.getEditors();
              const ed = eds[eds.length - 1];
              const model = ed?.getModel();
              if (!ed || !model) return false;
              const lastLine = model.getLineCount();
              const lastCol = model.getLineMaxColumn(lastLine);
              ed.executeEdits("test-edit", [
                {
                  range: new monaco.Range(lastLine, lastCol, lastLine, lastCol),
                  text: line,
                  forceMoveMarkers: true,
                },
              ]);
              return true;
            },
          };
        }, []);

        if (!seeded) {
          return <div data-testid="harness-seeding">seeding...</div>;
        }

        return (
          <ToastProvider>
            <div
              style={{
                width: "100vw",
                height: "100vh",
                display: "flex",
                flexDirection: "column",
                background: "var(--surface)",
                containerType: "inline-size",
                containerName: "fileviewer",
              }}
            >
              <FileViewer
                tab={{ path: filePath, title: fileTitle, agentKey: DEMO_AGENT.key }}
                agent={DEMO_AGENT}
                active={true}
              />
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__statusbar_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "editor-statusbar-acceptance-harness",
      resolveId(id) {
        if (id === "/__statusbar_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__statusbar_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Editor Status Bar Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__statusbar_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__statusbar_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(DESKTOP_ROOT, "node_modules", ".vite-test-statusbar-"));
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
          "marked",
          "monaco-editor",
        ],
      },
      logLevel: "error",
    });

    await vite.listen();
    const cdp = await HeadlessCdpSession.launch(chromeBin);
    t.after(async () => {
      await cdp.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      } catch {
        // ignore best-effort cleanup
      }
    });

    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${port}/__statusbar_harness.html`);

    // 1. Default edit mode convergence on normal code file (src/indent-4.ts)
    await cdp.waitFor(`document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`);
    const initialHeader = await cdp.evalJson<{
      hasExitEdit: boolean;
      hasDiscard: boolean;
      hasSave: boolean;
      saveDisabled: boolean;
      indentText: string;
      eolText: string;
      encodingText: string;
      nativeSelects: number;
      nativeCheckboxes: number;
    }>(`({
      hasExitEdit: (document.querySelector('.viewer-head')?.textContent || '').includes('退出编辑'),
      hasDiscard: document.querySelector('[data-testid="file-discard-btn"]') !== null,
      hasSave: document.querySelector('[data-testid="file-save-btn"]') !== null,
      saveDisabled: Boolean(document.querySelector('[data-testid="file-save-btn"]')?.hasAttribute('disabled')),
      indentText: (document.querySelector('[data-testid="monaco-status-indent"]')?.textContent || '').trim(),
      eolText: (document.querySelector('[data-testid="monaco-status-eol"]')?.textContent || '').trim(),
      encodingText: (document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim(),
      nativeSelects: document.querySelectorAll('select').length,
      nativeCheckboxes: document.querySelectorAll('input[type="checkbox"]').length,
    })`);
    assert.equal(initialHeader.hasExitEdit, false, "Clean normal code file header must not show 退出编辑");
    assert.equal(initialHeader.hasDiscard, false, "Clean code file must hide 放弃修改 until dirty");
    assert.equal(initialHeader.hasSave, true);
    assert.equal(initialHeader.saveDisabled, true);
    assert.equal(initialHeader.indentText, "空格: 4", "Must auto-detect 4-space indentation on open");
    assert.equal(initialHeader.eolText, "LF");
    assert.equal(initialHeader.encodingText, "UTF-8");
    assert.equal(initialHeader.nativeSelects, 0);
    assert.equal(initialHeader.nativeCheckboxes, 0);

    // 2. Click Line/Col button -> triggers Monaco Go to Line quick input -> jump to line 10
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-position"]')?.click()`);
    await cdp.waitFor(`(() => {
      const qi = document.querySelector('.quick-input-widget');
      return Boolean(qi && getComputedStyle(qi).display !== 'none');
    })()`);
    await cdp.send("Input.insertText", { text: "10" });
    await cdp.pressKey("Enter", "Enter", 13);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-position"]')?.textContent || '').includes('行 10')`);
    const afterGoto = await cdp.evalJson<{ lineNumber: number }>(`window.__statusBarHarness.getActiveModelState()`);
    assert.equal(afterGoto.lineNumber, 10, "Go to Line must move Monaco cursor to line 10");

    // 3. Indent Popover: change display width (空格: 2 -> 空格: 4), convert to Tabs, convert back to Spaces, re-detect
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-indent"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-indent-opt-spaces-2"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-indent"]') === null`);
    assert.equal(
      await cdp.evalJson<string>(`(document.querySelector('[data-testid="monaco-status-indent"]')?.textContent || '').trim()`),
      "空格: 2",
    );

    // Restore width to 4 then convert leading 4 spaces -> tabs
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-indent"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-indent-opt-spaces-4"]')?.click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-indent-convert-tabs"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-indent-convert-tabs"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-discard-btn"]') !== null`);

    const afterToTabs = await cdp.evalJson<{ value: string; insertSpaces: boolean; tabSize: number }>(
      `window.__statusBarHarness.getActiveModelState()`,
    );
    assert.equal(afterToTabs.insertSpaces, false);
    assert.ok(afterToTabs.value.includes("\n\tlet total = 0;\n"), "Convert to tabs must rewrite leading spaces into tabs");
    assert.ok(afterToTabs.value.includes("\n\t\t\ttotal += item;\n"));

    // Convert back to spaces & re-detect
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-indent-convert-spaces"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-indent-convert-spaces"]')?.click()`);
    const afterToSpaces = await cdp.evalJson<{ value: string; insertSpaces: boolean }>(
      `window.__statusBarHarness.getActiveModelState()`,
    );
    assert.equal(afterToSpaces.insertSpaces, true);
    assert.equal(afterToSpaces.value.includes("\t"), false, "Convert to spaces must remove all leading tabs");
    assert.ok(afterToSpaces.value.includes("\n    let total = 0;\n"));

    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-indent-redetect"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-indent-redetect"]')?.click()`);
    assert.equal(
      await cdp.evalJson<string>(`(document.querySelector('[data-testid="monaco-status-indent"]')?.textContent || '').trim()`),
      "空格: 4",
    );

    // 4. EOL Popover: switch LF -> CRLF -> marks dirty -> save persists \r\n -> switch back to LF
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-eol"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-eol"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-eol-opt-CRLF"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-eol"]')?.textContent || '').trim() === 'CRLF'`);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') !== null`);
    const crlfState = await cdp.evalJson<{ value: string; eol: string }>(`window.__statusBarHarness.getActiveModelState()`);
    assert.equal(crlfState.eol, "\r\n");
    assert.ok(crlfState.value.includes("\r\n"), "pushEOL(CRLF) must convert document line endings to CRLF");

    // Save CRLF to mockApi and verify persisted text has \r\n
    await cdp.evalJson(`document.querySelector('[data-testid="file-save-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') === null`);
    const persistedCrlf = await cdp.evalJson<{ text: string }>(`window.__statusBarHarness.readMockFile('src/indent-4.ts')`);
    assert.ok(persistedCrlf.text.includes("\r\n"), "Saving after CRLF switch must persist CRLF line endings");

    // 5. Encoding auto-detect (GB18030), Reopen with Encoding (clean & dirty PocketModal confirm), Save with Encoding (UTF-8 BOM & UTF-16 LE)
    await cdp.evalJson(`window.__statusBarHarness.openFile('src/gbk-demo.ts', 'gbk-demo.ts')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"][data-monaco-encoding="gb18030"]') !== null`,
    );
    const gbkOpened = await cdp.evalJson<{ encodingLabel: string; value: string }>(`(async () => ({
      encodingLabel: (document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim(),
      value: (await window.__statusBarHarness.getActiveModelState())?.value || '',
    }))()`);
    assert.equal(gbkOpened.encodingLabel, "GB18030");
    assert.ok(gbkOpened.value.includes("你好世界，编码切换无损保存"), "GB18030 Chinese file must auto-detect and decode cleanly");

    // Clean Reopen with Encoding -> Latin-1 (shows raw single-byte view), then back to GB18030
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-encoding"]') !== null`);
    const encMenuInfo = await cdp.evalJson<{ detectedMeta: string; optionCount: number }>(`({
      detectedMeta: (document.querySelector('[data-testid="monaco-encoding-detected-meta"]')?.textContent || '').trim(),
      optionCount: document.querySelectorAll('[data-testid^="monaco-encoding-opt-"]').length,
    })`);
    assert.match(encMenuInfo.detectedMeta, /自动检测.*GB18030/);
    assert.equal(encMenuInfo.optionCount, 9, "Encoding menu must expose all 9 supported encodings");

    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-iso-8859-1"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'Latin-1'`);
    const latinValue = await cdp.evalJson<string>(`(async () => (await window.__statusBarHarness.getActiveModelState())?.value || '')()`);
    assert.equal(latinValue.includes("你好世界"), false, "Reopening GB18030 bytes as Latin-1 must re-decode raw bytes");

    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-opt-gb18030"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-gb18030"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'GB18030'`);
    const restoredGbkValue = await cdp.evalJson<string>(`(async () => (await window.__statusBarHarness.getActiveModelState())?.value || '')()`);
    assert.ok(restoredGbkValue.includes("你好世界，编码切换无损保存"));

    // Dirty Reopen with Encoding MUST show PocketModal confirmation (preventing silent edit loss)
    await cdp.evalJson(`window.__statusBarHarness.appendLineInEditor('// unsaved-change\\n')`);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-opt-utf-8"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-utf-8"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="encoding-reopen-confirm-btn"]') !== null`);

    // Cancel confirmation first -> unsaved edit preserved
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('.pk-dialog button')).find((b) => (b.textContent || '').trim() === '取消');
      btn?.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="encoding-reopen-confirm-btn"]') === null`);
    const stillDirty = await cdp.evalJson<string>(`(async () => (await window.__statusBarHarness.getActiveModelState())?.value || '')()`);
    assert.ok(stillDirty.includes("// unsaved-change"), "Canceling dirty reopen modal must preserve unsaved edits");

    // Confirm dirty reopen as GB18030 -> discards unsaved edit cleanly
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-opt-gb18030"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-gb18030"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="encoding-reopen-confirm-btn"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="encoding-reopen-confirm-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') === null`);
    const afterConfirmReopen = await cdp.evalJson<string>(`(async () => (await window.__statusBarHarness.getActiveModelState())?.value || '')()`);
    assert.equal(afterConfirmReopen.includes("// unsaved-change"), false);
    assert.ok(afterConfirmReopen.includes("你好世界，编码切换无损保存"));

    // Save with Encoding: GB18030 -> UTF-8 with BOM -> UTF-16 LE
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-save"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-utf-8-bom"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'UTF-8 BOM'`);
    const savedBom = await cdp.evalJson<{ encoding: string; bom: boolean; text: string }>(
      `window.__statusBarHarness.readMockFile('src/gbk-demo.ts')`,
    );
    assert.equal(savedBom.encoding, "utf-8-bom");
    assert.equal(savedBom.bom, true);
    assert.ok(savedBom.text.includes("你好世界，编码切换无损保存"));

    // P1-1 (same file): Reopening encoding popover after Save-with-Encoding MUST reset tab back to safe "reopen"
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-reopen"]') !== null`);
    const sameFileTabState = await cdp.evalJson<{ reopenSelected: string | null; saveSelected: string | null }>(`({
      reopenSelected: document.querySelector('[data-testid="monaco-encoding-tab-reopen"]')?.getAttribute('aria-selected') ?? null,
      saveSelected: document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.getAttribute('aria-selected') ?? null,
    })`);
    assert.equal(sameFileTabState.reopenSelected, "true", "Encoding popover must reset to reopen tab after saving");
    assert.equal(sameFileTabState.saveSelected, "false");

    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-utf-16le"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'UTF-16 LE'`);
    const savedUtf16 = await cdp.evalJson<{ encoding: string; bom: boolean; text: string }>(
      `window.__statusBarHarness.readMockFile('src/gbk-demo.ts')`,
    );
    assert.equal(savedUtf16.encoding, "utf-16le");
    assert.equal(savedUtf16.bom, true);
    assert.ok(savedUtf16.text.includes("你好世界，编码切换无损保存"));

    // P1-1 (reused instance across file switch): Switch from src/gbk-demo.ts to src/indent-4.ts WITHOUT unmounting FileViewer
    const indentBeforeSwitch = await cdp.evalJson<{ encoding: string; mtime: number }>(
      `window.__statusBarHarness.readMockFile('src/indent-4.ts')`,
    );
    await cdp.evalJson(`window.__statusBarHarness.openFile('src/indent-4.ts', 'indent-4.ts')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"][data-monaco-encoding="utf-8"]') !== null`,
    );
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-reopen"]') !== null`);
    const switchedTabState = await cdp.evalJson<{ reopenSelected: string | null; saveSelected: string | null }>(`({
      reopenSelected: document.querySelector('[data-testid="monaco-encoding-tab-reopen"]')?.getAttribute('aria-selected') ?? null,
      saveSelected: document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.getAttribute('aria-selected') ?? null,
    })`);
    assert.equal(
      switchedTabState.reopenSelected,
      "true",
      "Switching files on reused PocketMonacoEditor must default encoding popover to reopen",
    );
    assert.equal(switchedTabState.saveSelected, "false");
    // Clicking an encoding must REOPEN (never silently overwrite disk!)
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-iso-8859-1"]')?.click()`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'Latin-1'`);
    const indentAfterReopen = await cdp.evalJson<{ encoding: string; mtime: number }>(
      `window.__statusBarHarness.readMockFile('src/indent-4.ts')`,
    );
    assert.equal(indentAfterReopen.encoding, indentBeforeSwitch.encoding, "Reopen click must not alter file encoding on disk");
    assert.equal(indentAfterReopen.mtime, indentBeforeSwitch.mtime, "Reopen click must not write or bump mtime on disk");

    // P1-1 (popover left open on Save tab during file switch): open Save tab, switch file without closing -> popover closes & resets to reopen
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-save"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.click()`);
    await cdp.evalJson(`window.__statusBarHarness.openFile('src/gbk-demo.ts', 'gbk-demo.ts')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"][data-monaco-encoding="utf-16le"]') !== null`,
    );
    assert.equal(
      await cdp.evalJson<boolean>(`document.querySelector('[data-testid="monaco-popover-encoding"]') === null`),
      true,
      "Switching files while encoding popover is open must close the popover",
    );
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-reopen"]') !== null`);
    assert.equal(
      await cdp.evalJson<string | null>(
        `document.querySelector('[data-testid="monaco-encoding-tab-reopen"]')?.getAttribute('aria-selected') ?? null`,
      ),
      "true",
      "Encoding popover left on save tab before file switch must reset to reopen on new file",
    );
    await cdp.pressKey("Escape", "Escape", 27);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-popover-encoding"]') === null`);

    // P2-1: Conflict modal forced overwrite preserves targetEncoding from "通过编码保存" & cancel clears pending encoding
    await cdp.evalJson(
      `window.__statusBarHarness.mutateMockFileExternally('src/gbk-demo.ts', '// external disk update\\n', 'utf-16le')`,
    );
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-save"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-gb18030"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') !== null`);

    const beforeForceConfirm = await cdp.evalJson<{ encoding: string }>(
      `window.__statusBarHarness.readMockFile('src/gbk-demo.ts')`,
    );
    assert.equal(beforeForceConfirm.encoding, "utf-16le", "Conflict modal must block write until user chooses overwrite");

    await cdp.evalJson(`document.querySelector('[data-testid="conflict-force-save-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') === null`);
    await cdp.waitFor(`(document.querySelector('[data-testid="monaco-status-encoding"]')?.textContent || '').trim() === 'GB18030'`);
    const afterForceConfirm = await cdp.evalJson<{ encoding: string; bom: boolean; text: string }>(
      `window.__statusBarHarness.readMockFile('src/gbk-demo.ts')`,
    );
    assert.equal(afterForceConfirm.encoding, "gb18030", "Forced overwrite after save-with-encoding conflict must preserve targetEncoding");
    assert.equal(afterForceConfirm.bom, false);
    assert.ok(afterForceConfirm.text.includes("你好世界，编码切换无损保存"));

    // Verify canceling a save-with-encoding conflict does NOT leak targetEncoding into a subsequent normal Save conflict
    await cdp.evalJson(
      `window.__statusBarHarness.mutateMockFileExternally('src/gbk-demo.ts', '// external update 2\\n', 'gb18030')`,
    );
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-encoding"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="monaco-encoding-tab-save"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-tab-save"]')?.click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-encoding-opt-utf-8-bom"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') !== null`);
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('.pk-dialog button')).find((b) => (b.textContent || '').trim() === '取消');
      btn?.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') === null`);
    await cdp.evalJson(`window.__statusBarHarness.appendLineInEditor('// normal-save-after-cancel\\n')`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-save-btn"]:not([disabled])') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="file-save-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="conflict-force-save-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="conflict-force-save-btn"]') === null`);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') === null`);
    const afterNormalConflictSave = await cdp.evalJson<{ encoding: string; bom: boolean; text: string }>(
      `window.__statusBarHarness.readMockFile('src/gbk-demo.ts')`,
    );
    assert.equal(afterNormalConflictSave.encoding, "gb18030", "Canceled save-with-encoding conflict must not leak target encoding");
    assert.equal(afterNormalConflictSave.bom, false);
    assert.ok(afterNormalConflictSave.text.includes("// normal-save-after-cancel"));

    // 6. Language switcher (PocketSelect, 0 native <select>)
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-lang-wrap"] button')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-select-content') !== null`);
    await cdp.evalJson(`(() => {
      const items = Array.from(document.querySelectorAll('.pk-select-item'));
      const py = items.find((el) => (el.textContent || '').trim() === 'Python');
      py?.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="pocket-monaco-editor"]')?.getAttribute('data-monaco-lang') === 'python'`);
    assert.equal(await cdp.evalJson<number>(`document.querySelectorAll('select').length`), 0);

    // 7. Markdown keeps clean [预览 | 编辑] toggle
    await cdp.evalJson(`window.__statusBarHarness.openFile('docs/statusbar-note.md', 'statusbar-note.md')`);
    await cdp.waitFor(`document.querySelector('.viewer-md') !== null`);
    const mdSegs = await cdp.evalJson<string[]>(
      `Array.from(document.querySelectorAll('.viewer-head .segmented button')).map((b) => (b.textContent || '').trim())`,
    );
    assert.deepEqual(mdSegs, ["预览", "编辑"]);

    // 8. Light & Dark + Wide/Medium/Narrow viewport geometry audit (0 clipping, 0 occlusion for both status bar & open popovers)
    await cdp.evalJson(`window.__statusBarHarness.openFile('src/gbk-demo.ts', 'gbk-demo.ts')`);
    await cdp.waitFor(`document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`);

    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`window.__statusBarHarness.setTheme('${theme}')`);
      for (const [w, h] of [[1280, 800], [680, 720], [360, 720]] as const) {
        await cdp.setViewport(w, h);
        // Audit status bar buttons
        const barGeo = await cdp.evalJson<{ clipped: string[]; occluded: string[]; nativeCount: number }>(`(() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const clipped = [];
          const occluded = [];
          const btns = Array.from(document.querySelectorAll('.pocket-monaco-status button'));
          for (const btn of btns) {
            const st = getComputedStyle(btn);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const r = btn.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
              clipped.push(btn.getAttribute('data-testid') || (btn.textContent || '').trim());
              continue;
            }
            const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
            const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== btn && !btn.contains(hit))) {
              occluded.push(btn.getAttribute('data-testid') || (btn.textContent || '').trim());
            }
          }
          return {
            clipped,
            occluded,
            nativeCount: document.querySelectorAll('select, input[type="checkbox"]').length,
          };
        })()`);
        assert.equal(barGeo.nativeCount, 0, `Zero native select/checkbox in ${theme} @ ${w}x${h}`);
        assert.deepEqual(barGeo.clipped, [], `Status bar buttons clipped in ${theme} @ ${w}x${h}`);
        assert.deepEqual(barGeo.occluded, [], `Status bar buttons occluded in ${theme} @ ${w}x${h}`);

        // Audit all 3 interactive popovers (encoding, indent, eol) for 0 viewport clip & strictly above status bar
        for (const [btnTestId, popTestId] of [
          ["monaco-status-encoding", "monaco-popover-encoding"],
          ["monaco-status-indent", "monaco-popover-indent"],
          ["monaco-status-eol", "monaco-popover-eol"],
        ] as const) {
          await cdp.evalJson(`document.querySelector('[data-testid="${btnTestId}"]')?.click()`);
          await cdp.waitFor(`document.querySelector('[data-testid="${popTestId}"]') !== null`);
          const popGeo = await cdp.evalJson<{ clipped: boolean; overlapsBar: boolean; rect: { left: number; top: number; right: number; bottom: number } }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const pop = document.querySelector('[data-testid="${popTestId}"]').getBoundingClientRect();
            const bar = document.querySelector('[data-testid="pocket-monaco-status"]').getBoundingClientRect();
            return {
              clipped: pop.left < -0.5 || pop.top < -0.5 || pop.right > vw + 0.5 || pop.bottom > vh + 0.5,
              overlapsBar: pop.bottom > bar.top + 0.5,
              rect: { left: Math.round(pop.left), top: Math.round(pop.top), right: Math.round(pop.right), bottom: Math.round(pop.bottom) },
            };
          })()`);
          assert.equal(popGeo.clipped, false, `${popTestId} clipped in ${theme} @ ${w}x${h}: ${JSON.stringify(popGeo.rect)}`);
          assert.equal(popGeo.overlapsBar, false, `${popTestId} must sit above status bar in ${theme} @ ${w}x${h}`);
          await cdp.pressKey("Escape", "Escape", 27);
          await cdp.waitFor(`document.querySelector('[data-testid="${popTestId}"]') === null`);
        }
      }
    }

    assert.deepEqual(cdp.pageErrors, [], `Zero uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Zero console errors: ${cdp.consoleErrors.join("; ")}`);
  });
});
