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
  buildPocketMonacoThemeData,
  evaluateLargeFileEditorProfile,
  isMonacoEditorDomTarget,
  MONACO_LARGE_FILE_BYTES,
  MONACO_LANGUAGE_CHOICES,
  MONACO_LONG_LINE_CHARS,
  resolveMonacoLanguageId,
  shouldDesktopShellYieldKeyToMonaco,
} from "../src/lib/monacoSetup.ts";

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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-monaco-cdp-"));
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

  async dispatchShortcut(key: string, code: string, modifiers: number): Promise<void> {
    const vk = key.length === 1 ? key.toUpperCase().charCodeAt(0) : key === "Escape" ? 27 : 0;
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      modifiers,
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

describe("Track 11: Professional Monaco Code Editor unit, guardrail, bundle, and real-Chrome acceptance", () => {
  test("resolveMonacoLanguageId covers 50+ languages and special filenames deterministically", () => {
    assert.ok(MONACO_LANGUAGE_CHOICES.length >= 50, `Expected >= 50 language choices, got ${MONACO_LANGUAGE_CHOICES.length}`);
    const cases: Array<[string, string]> = [
      ["src/app.tsx", "typescript"],
      ["src/worker.mts", "typescript"],
      ["scripts/build.mjs", "javascript"],
      ["package.json", "json"],
      ["tsconfig.json", "json"],
      ["styles/main.scss", "scss"],
      ["styles/theme.less", "less"],
      ["index.html", "html"],
      ["App.vue", "html"],
      ["README.md", "markdown"],
      ["docs/guide.mdx", "mdx"],
      ["server.py", "python"],
      ["src/main.rs", "rust"],
      ["cmd/app/main.go", "go"],
      ["App.java", "java"],
      ["Main.kt", "kotlin"],
      ["App.swift", "swift"],
      ["engine.cpp", "cpp"],
      ["Program.cs", "csharp"],
      ["index.php", "php"],
      ["Gemfile", "ruby"],
      ["deploy.sh", "shell"],
      ["script.ps1", "powershell"],
      ["schema.sql", "sql"],
      ["docker-compose.yml", "yaml"],
      ["Cargo.toml", "ini"],
      ["Dockerfile", "dockerfile"],
      ["Dockerfile.prod", "dockerfile"],
      [".env.local", "ini"],
      ["schema.graphql", "graphql"],
      ["service.proto", "protobuf"],
      ["main.tf", "hcl"],
      ["Token.sol", "solidity"],
      ["shader.wgsl", "wgsl"],
      ["notes.txt", "plaintext"],
    ];
    for (const [filePath, expected] of cases) {
      assert.equal(resolveMonacoLanguageId(filePath), expected, `Mismatch for ${filePath}`);
    }
    assert.equal(resolveMonacoLanguageId("unknown-file", "rust"), "rust");
  });

  test("evaluateLargeFileEditorProfile protects > 2 MiB documents and > 100K single lines", () => {
    const small = evaluateLargeFileEditorProfile("const x = 1;\nconsole.log(x);\n");
    assert.equal(small.isLargeFile, false);
    assert.equal(small.disableMinimap, false);
    assert.equal(small.disableWordWrap, false);

    const overBytes = "a".repeat(MONACO_LARGE_FILE_BYTES + 256);
    const bytesProfile = evaluateLargeFileEditorProfile(overBytes);
    assert.equal(bytesProfile.isLargeFile, true);
    assert.equal(bytesProfile.reason, "bytes");
    assert.equal(bytesProfile.disableMinimap, true);
    assert.equal(bytesProfile.disableWordWrap, true);
    assert.equal(bytesProfile.disableStickyScroll, true);
    assert.equal(bytesProfile.disableFolding, true);

    const longLine = "z".repeat(MONACO_LONG_LINE_CHARS + 10);
    const lineProfile = evaluateLargeFileEditorProfile(longLine);
    assert.equal(lineProfile.isLargeFile, true);
    assert.equal(lineProfile.reason, "long-line");
    assert.equal(lineProfile.disableMinimap, true);
  });

  test("shouldDesktopShellYieldKeyToMonaco prevents global shortcut hijacking only when Monaco is focused", () => {
    const monacoTarget = {
      closest: (sel: string) => (sel.includes(".monaco-editor") ? ({} as Element) : null),
    } as unknown as EventTarget;
    const outsideTarget = {
      closest: () => null,
    } as unknown as EventTarget;

    assert.equal(isMonacoEditorDomTarget(monacoTarget), true);
    assert.equal(isMonacoEditorDomTarget(outsideTarget), false);

    const combos: Array<{ key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }> = [
      { key: "Escape" },
      { key: "F1" },
      { key: "s", metaKey: true },
      { key: "f", metaKey: true },
      { key: "h", metaKey: true },
      { key: "d", metaKey: true },
      { key: "/", metaKey: true },
      { key: "g", ctrlKey: true },
      { key: "z", altKey: true },
      { key: "ArrowUp", altKey: true },
      { key: "ArrowDown", altKey: true, shiftKey: true },
      { key: "z", metaKey: true, shiftKey: true },
    ];
    for (const c of combos) {
      assert.equal(
        shouldDesktopShellYieldKeyToMonaco({
          key: c.key,
          metaKey: Boolean(c.metaKey),
          ctrlKey: Boolean(c.ctrlKey),
          altKey: Boolean(c.altKey),
          shiftKey: Boolean(c.shiftKey),
          target: monacoTarget,
        }),
        true,
        `Must yield ${JSON.stringify(c)} inside Monaco`,
      );
      assert.equal(
        shouldDesktopShellYieldKeyToMonaco({
          key: c.key,
          metaKey: Boolean(c.metaKey),
          ctrlKey: Boolean(c.ctrlKey),
          altKey: Boolean(c.altKey),
          shiftKey: Boolean(c.shiftKey),
          target: outsideTarget,
        }),
        false,
        `Must NOT yield ${JSON.stringify(c)} outside Monaco`,
      );
    }

    // P2-2 regression: macOS Cmd+Option+F (Find & Replace) and Cmd+Option+ArrowUp/Down (Add Cursor Above/Below)
    for (const c of [
      { key: "f", metaKey: true, altKey: true },
      { key: "ArrowUp", metaKey: true, altKey: true },
      { key: "ArrowDown", metaKey: true, altKey: true },
    ]) {
      assert.equal(
        shouldDesktopShellYieldKeyToMonaco({
          key: c.key,
          metaKey: c.metaKey,
          ctrlKey: false,
          altKey: c.altKey,
          shiftKey: false,
          target: monacoTarget,
        }),
        true,
        `Must yield macOS shortcut ${JSON.stringify(c)} when Monaco is focused`,
      );
    }
  });

  test("theme builder, lazy-loading architecture, zero automaticLayout polling, and brand purity guardrails", () => {
    const light = buildPocketMonacoThemeData("light", {
      surface: "rgb(255, 255, 255)",
      ink: "#111827",
      synKeyword: "#1D4ED8",
    });
    const dark = buildPocketMonacoThemeData("dark", {
      surface: "#16171C",
      ink: "#F4F4F5",
      synKeyword: "#93C5FD",
    });
    assert.equal(light.base, "vs");
    assert.equal(dark.base, "vs-dark");
    assert.equal(light.colors["editor.background"], "#FFFFFF");
    assert.equal(dark.colors["editor.background"], "#16171C");

    const setupSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/lib/monacoSetup.ts"), "utf8");
    const loaderSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/lib/monacoLoader.ts"), "utf8");
    const compSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/PocketMonacoEditor.tsx"), "utf8");
    const workbenchSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");

    // P1-7 regression: zero per-keystroke full-document TextEncoder/split("\n") on large files
    assert.doesNotMatch(
      compSrc,
      /evaluateLargeFileEditorProfile\(value\),\s*\[value\]/,
      "largeProfile MUST depend on fileKey (file load), NEVER [value] per keystroke",
    );
    assert.match(compSrc, /model\.getLineCount\(\)/, "editor line count MUST use O(1) model.getLineCount()");
    assert.doesNotMatch(
      workbenchSrc,
      /draft\.split\(["']\\n["']\)\.length/,
      "WorkbenchView MUST NOT run draft.split('\\n') on every keystroke",
    );
    assert.doesNotMatch(
      workbenchSrc,
      /useMemo\(\(\)\s*=>\s*\(editing\s*\?\s*utf8ByteLength\(draft\)/,
      "WorkbenchView MUST NOT run full utf8ByteLength(draft) on every keystroke",
    );

    // Zero automaticLayout: true polling (Issue #98 WebKit CPU guardrail)
    assert.match(compSrc, /automaticLayout:\s*false/);
    assert.doesNotMatch(compSrc, /automaticLayout:\s*true/);
    assert.match(compSrc, /new ResizeObserver/);
    assert.match(compSrc, /requestAnimationFrame/);
    assert.match(compSrc, /editor\.dispose\(\)/);
    assert.match(compSrc, /model\.dispose\(\)/);

    // Strictly lazy-loaded: zero top-level runtime import("monaco-editor") in setup or component
    assert.doesNotMatch(setupSrc, /^import\s+(?!type\b)[^;\n]*["']monaco-editor["']/m);
    assert.doesNotMatch(compSrc, /^import\s+(?!type\b)[^;\n]*["']monaco-editor["']/m);
    assert.match(loaderSrc, /import\(["']monaco-editor["']\)/);

    // Offline zero CDN & zero forbidden external product labels
    for (const [name, src] of [
      ["monacoSetup.ts", setupSrc],
      ["monacoLoader.ts", loaderSrc],
      ["PocketMonacoEditor.tsx", compSrc],
    ] as const) {
      assert.doesNotMatch(src, /https?:\/\/(?:cdn\.|unpkg\.|cdnjs\.)/i, `${name} must not reference any external CDN`);
      assert.doesNotMatch(src, /\b(?:VS\s*Code|Visual\s+Studio\s+Code)\b/i, `${name} must stay brand-pure`);
    }

    // Verify production dist bundle has ZERO monaco modulepreload / stylesheet in index.html
    const distIndex = path.join(DESKTOP_ROOT, "dist/index.html");
    if (fs.existsSync(distIndex)) {
      const html = fs.readFileSync(distIndex, "utf8");
      assert.doesNotMatch(html, /vendor-monaco/i, "dist/index.html must never modulepreload or eagerly link vendor-monaco");
      const assetsDir = path.join(DESKTOP_ROOT, "dist/assets");
      const files = fs.readdirSync(assetsDir);
      assert.ok(files.some((f) => f.includes("vendor-monaco") && f.endsWith(".js")), "dist/assets must include lazy vendor-monaco chunk");
      for (const workerPrefix of ["editor.worker", "json.worker", "css.worker", "html.worker", "ts.worker"]) {
        assert.ok(
          files.some((f) => f.startsWith(workerPrefix) && f.endsWith(".js")),
          `dist/assets must bundle offline local ${workerPrefix}`,
        );
      }
    }
  });

  test("real Headless Chrome: double-click source->Monaco, typing, Cmd/Ctrl+D multi-cursor, Find/Replace, Cmd+S save, conflict modal, Light/Dark, resize 0-clip, unmount 0-leak", async (t) => {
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
      import { PocketButton, PocketModal, ToastProvider } from "./src/components/PocketUI";
      import { VirtualizedCodeViewer } from "./src/components/VirtualizedCodeViewer";
      import { PocketMonacoEditor, type MonacoInitialCursor, type PocketMonacoEditorHandle } from "./src/components/PocketMonacoEditor";
      import { loadMonacoEngine } from "./src/lib/monacoLoader";
      import { shouldDesktopShellYieldKeyToMonaco } from "./src/lib/monacoSetup";

      const SAMPLE_LINES = [
        "import { formatStatus } from './status';",
        "",
        "export interface TaskItem {",
        "  id: string;",
        "  targetToken: string;",
        "  active: boolean;",
        "}",
        "",
        "export function runDemo(items: TaskItem[]): string[] {",
        "  const targetToken = 'alpha';",
        "  const results: string[] = [];",
        "  for (const item of items) {",
        "    if (item.active) {",
        "      results.push(formatStatus(targetToken, item.id));",
        "    }",
        "  }",
        "  return results;",
        "}",
        ...Array.from({ length: 42 }, (_, idx) => \`// trailing line \${idx + 19} keeping scroll realistic\`),
      ];
      const INITIAL_TEXT = SAMPLE_LINES.join("\\n");

      function HarnessApp() {
        const [mode, setMode] = useState<"source" | "edit" | "unmounted">("source");
        const [text, setText] = useState(INITIAL_TEXT);
        const [draft, setDraft] = useState(INITIAL_TEXT);
        const [cursor, setCursor] = useState<MonacoInitialCursor | null>(null);
        const [saveCount, setSaveCount] = useState(0);
        const [exitCount, setExitCount] = useState(0);
        const [conflictOpen, setConflictOpen] = useState(false);
        const [shellHijackCount, setShellHijackCount] = useState(0);
        const editorRef = useRef<PocketMonacoEditorHandle | null>(null);

        React.useEffect(() => {
          const onGlobalKey = (e: KeyboardEvent) => {
            if (shouldDesktopShellYieldKeyToMonaco(e)) return;
            const mod = e.metaKey || e.ctrlKey;
            const k = e.key.toLowerCase();
            if (e.key === "Escape" || (mod && (k === "d" || k === "f" || k === "h" || k === "s" || k === "/"))) {
              setShellHijackCount((n) => n + 1);
            }
          };
          window.addEventListener("keydown", onGlobalKey);
          return () => window.removeEventListener("keydown", onGlobalKey);
        }, []);

        (window as any).__monacoHarness = {
          getDraft: () => draft,
          getSaveCount: () => saveCount,
          getExitCount: () => exitCount,
          getShellHijackCount: () => shellHijackCount,
          getMode: () => mode,
          openConflict: () => setConflictOpen(true),
          closeConflict: () => setConflictOpen(false),
          unmountEditor: () => setMode("unmounted"),
          getEditor: () => editorRef.current?.getEditor() ?? null,
          getEditorStats: () => {
            const ed = editorRef.current?.getEditor();
            if (!ed) return null;
            const sels = ed.getSelections() ?? [];
            return {
              position: ed.getPosition(),
              selectionCount: sels.length,
              value: ed.getValue(),
            };
          },
          focusAtToken: (needle: string) => {
            const ed = editorRef.current?.getEditor();
            if (!ed) return false;
            const model = ed.getModel();
            if (!model) return false;
            const hits = model.findMatches(needle, false, false, true, null, false);
            if (!hits.length) return false;
            ed.setSelection(hits[0].range);
            ed.focus();
            return true;
          },
          getMonacoCounts: async () => {
            const mod = await loadMonacoEngine();
            return {
              models: mod.editor.getModels().length,
              editors: mod.editor.getEditors().length,
            };
          },
        };

        const dirty = mode === "edit" && draft !== text;

        return (
          <ToastProvider>
            <div style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", background: "var(--surface)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 12px", borderBottom: "1px solid var(--divider)" }}>
                <span data-testid="harness-mode">{mode}</span>
                {dirty ? <span data-testid="harness-dirty">未保存</span> : <span data-testid="harness-clean">已同步</span>}
                <span data-testid="harness-saves">{saveCount}</span>
                <span data-testid="harness-hijacks">{shellHijackCount}</span>
                <button type="button" data-testid="btn-unmount" onClick={() => setMode("unmounted")}>卸载</button>
              </div>
              <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", containerType: "inline-size", containerName: "fileviewer" }}>
                {mode === "source" ? (
                  <VirtualizedCodeViewer
                    fileKey="demo:src/task.ts"
                    filePath="src/task.ts"
                    lines={text.split("\\n")}
                    codeLang="ts"
                    onDoubleClickLine={(target) => {
                      setDraft(text);
                      setCursor(target);
                      setMode("edit");
                    }}
                  />
                ) : mode === "edit" ? (
                  <PocketMonacoEditor
                    ref={editorRef}
                    fileKey="demo:src/task.ts"
                    filePath="src/task.ts"
                    codeLang="ts"
                    value={draft}
                    onChange={setDraft}
                    onSave={() => {
                      setSaveCount((n) => n + 1);
                      setText(draft);
                    }}
                    onRequestExit={() => setExitCount((n) => n + 1)}
                    initialCursor={cursor}
                    dirty={dirty}
                    saving={false}
                    active={true}
                  />
                ) : (
                  <div data-testid="unmounted-state" style={{ padding: 20 }}>已卸载编辑器</div>
                )}
              </div>
              <PocketModal open={conflictOpen} onOpenChange={setConflictOpen} title="文件已被外部修改" subtitle="磁盘文件已更新">
                <div className="file-modal-actions">
                  <PocketButton variant="soft" onClick={() => setConflictOpen(false)}>重新加载最新内容</PocketButton>
                  <PocketButton variant="danger" onClick={() => setConflictOpen(false)}>强制覆盖保存</PocketButton>
                </div>
              </PocketModal>
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__monaco_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "monaco-acceptance-harness",
      resolveId(id) {
        if (id === "/__monaco_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__monaco_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Monaco Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__monaco_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__monaco_harness.html", rawHtml)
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
    // P0-1 fix: dedicated per-test Vite cacheDir under node_modules prevents --test-concurrency=2 races AND avoids /@fs dynamic chunk issues
    const viteCacheDir = fs.mkdtempSync(path.join(DESKTOP_ROOT, "node_modules", ".vite-test-monaco-"));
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
    await cdp.setViewport(1380, 860);
    await cdp.goto(`http://127.0.0.1:${port}/__monaco_harness.html`);

    // 1. Double-click line 14 in read-only VirtualizedCodeViewer -> enters Monaco right on line 14
    await cdp.waitFor("Boolean(document.querySelector('.cv-row[data-cv-line=\"14\"]'))");
    await cdp.evalJson(`(() => {
      const row = document.querySelector('.cv-row[data-cv-line="14"]');
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: rect.left + 32, clientY: rect.top + rect.height / 2 }));
    })()`);

    await cdp.waitFor("document.querySelector('[data-testid=\"pocket-monaco-editor\"]')?.getAttribute('data-monaco-ready') === '1'");
    await cdp.waitFor("document.querySelectorAll('.monaco-editor .view-lines .mtk1, .monaco-editor .view-lines span[class*=\"mtk\"]').length > 5");

    const afterDblClick = await cdp.evalJson<{
      posText: string;
      nativeSelectCount: number;
      lineNumber: number;
    }>(`({
      posText: document.querySelector('[data-testid="monaco-status-position"]')?.textContent || '',
      nativeSelectCount: document.querySelectorAll('select').length,
      lineNumber: window.__monacoHarness.getEditorStats()?.position?.lineNumber || 0,
    })`);
    assert.equal(afterDblClick.lineNumber, 14, `Expected double-click to land on line 14, got ${afterDblClick.lineNumber}`);
    assert.match(afterDblClick.posText, /行 14/);
    assert.equal(afterDblClick.nativeSelectCount, 0, "Must use PocketSelect, never native <select>");

    // 2. Real typing updates draft & dirty state
    await cdp.evalJson(`(() => {
      const ed = window.__monacoHarness.getEditor();
      ed.setPosition({ lineNumber: 2, column: 1 });
      ed.focus();
    })()`);
    await cdp.send("Input.insertText", { text: "const liveTyped = 42;" });
    await cdp.waitFor("window.__monacoHarness.getDraft().includes('const liveTyped = 42;')");
    const dirtyVisible = await cdp.evalJson<boolean>(`Boolean(document.querySelector('[data-testid="harness-dirty"]'))`);
    assert.equal(dirtyVisible, true, "Typing must mark draft dirty");

    // 3. Multi-cursor Cmd/Ctrl+D edits multiple occurrences with 0 DesktopShell hijacks
    const focusedToken = await cdp.evalJson<boolean>(`window.__monacoHarness.focusAtToken('targetToken')`);
    assert.equal(focusedToken, true);
    const primaryModBit = process.platform === "darwin" ? 4 : 2; // CDP bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8
    await cdp.dispatchShortcut("d", "KeyD", primaryModBit);
    await cdp.dispatchShortcut("d", "KeyD", primaryModBit);
    await cdp.waitFor("(window.__monacoHarness.getEditorStats()?.selectionCount || 0) >= 2");
    const multiStatus = await cdp.evalJson<{ count: number; posText: string; hijacks: number }>(`({
      count: window.__monacoHarness.getEditorStats()?.selectionCount || 0,
      posText: document.querySelector('[data-testid="monaco-status-position"]')?.textContent || '',
      hijacks: window.__monacoHarness.getShellHijackCount(),
    })`);
    assert.ok(multiStatus.count >= 2, `Expected multi-cursor >= 2, got ${multiStatus.count}`);
    assert.match(multiStatus.posText, /光标/);
    assert.equal(multiStatus.hijacks, 0, "DesktopShell must never hijack Cmd/Ctrl+D");

    // 4. Native Find & Replace (Cmd/Ctrl+H) opens widget, and Escape closes Find FIRST without exiting edit mode
    await cdp.dispatchShortcut("h", "KeyH", primaryModBit);
    await cdp.waitFor("Boolean(document.querySelector('.monaco-editor .find-widget.visible'))");
    await cdp.dispatchShortcut("Escape", "Escape", 0);
    await cdp.waitFor("!document.querySelector('.monaco-editor .find-widget.visible')");
    const exitAfterFindEsc = await cdp.evalJson<number>(`window.__monacoHarness.getExitCount()`);
    assert.equal(exitAfterFindEsc, 0, "Escape closing Find widget must NOT exit edit mode");

    // 5. Cmd/Ctrl+S saves cleanly with 0 hijacks
    await cdp.evalJson(`window.__monacoHarness.getEditor()?.focus()`);
    await cdp.dispatchShortcut("s", "KeyS", primaryModBit);
    await cdp.waitFor("window.__monacoHarness.getSaveCount() === 1");
    assert.equal(await cdp.evalJson<number>(`window.__monacoHarness.getShellHijackCount()`), 0);

    // 6. External modification conflict PocketModal renders cleanly
    await cdp.evalJson(`window.__monacoHarness.openConflict()`);
    await cdp.waitFor("document.body.textContent.includes('文件已被外部修改') && document.body.textContent.includes('强制覆盖保存')");
    await cdp.evalJson(`window.__monacoHarness.closeConflict()`);

    // 7. Status bar interactive toggles (indent, EOL, wrap, minimap)
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-indent"]').click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-eol"]').click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-wrap"]').click()`);
    await cdp.evalJson(`document.querySelector('[data-testid="monaco-status-minimap"]').click()`);
    const statusAfterToggles = await cdp.evalJson<{ indent: string; eol: string; wrap: string | null; minimap: string | null }>(`({
      indent: document.querySelector('[data-testid="monaco-status-indent"]')?.textContent || '',
      eol: document.querySelector('[data-testid="monaco-status-eol"]')?.textContent || '',
      wrap: document.querySelector('[data-testid="monaco-status-wrap"]')?.getAttribute('aria-pressed'),
      minimap: document.querySelector('[data-testid="monaco-status-minimap"]')?.getAttribute('aria-pressed'),
    })`);
    assert.equal(statusAfterToggles.indent, "空格: 4");
    assert.equal(statusAfterToggles.eol, "CRLF");
    assert.equal(statusAfterToggles.wrap, "true");
    assert.equal(statusAfterToggles.minimap, "false");

    // 8. Light <-> Dark theme live switch & Wide (1380x860) -> Narrow (820x720) resize 0-clip / 0-occlusion
    await cdp.evalJson(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await cdp.waitFor("document.querySelector('[data-testid=\"pocket-monaco-editor\"]')?.getAttribute('data-monaco-theme') === 'pocket-dark'");
    const darkBg = await cdp.evalJson<string>(`getComputedStyle(document.querySelector('.monaco-editor')).backgroundColor`);
    assert.notEqual(darkBg, "rgb(255, 255, 255)", `Dark theme background must switch away from white, got ${darkBg}`);

    await cdp.setViewport(820, 720);
    await new Promise((r) => setTimeout(r, 150));
    const narrowAudit = await cdp.evalJson<{
      overflowX: boolean;
      clippedButtons: string[];
      occludedButtons: string[];
      editorWidth: number;
    }>(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const buttons = [...document.querySelectorAll('.pocket-monaco-status button')];
      const clipped = [];
      const occluded = [];
      for (const btn of buttons) {
        const st = getComputedStyle(btn);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
          clipped.push(btn.getAttribute('data-testid') || btn.textContent || 'btn');
        }
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || (hit !== btn && !btn.contains(hit))) {
          occluded.push(btn.getAttribute('data-testid') || btn.textContent || 'btn');
        }
      }
      const edRect = document.querySelector('.monaco-editor')?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > vw + 1,
        clippedButtons: clipped,
        occludedButtons: occluded,
        editorWidth: Math.round(edRect?.width ?? 0),
      };
    })()`);
    assert.equal(narrowAudit.overflowX, false, "Narrow split must have 0 horizontal overflow");
    assert.deepEqual(narrowAudit.clippedButtons, [], `Status buttons clipped: ${narrowAudit.clippedButtons.join(", ")}`);
    assert.deepEqual(narrowAudit.occludedButtons, [], `Status buttons occluded: ${narrowAudit.occludedButtons.join(", ")}`);
    assert.ok(narrowAudit.editorWidth > 600 && narrowAudit.editorWidth <= 820, `ResizeObserver must refit Monaco to narrow width, got ${narrowAudit.editorWidth}`);

    // Switch back to Light theme
    await cdp.evalJson(`document.documentElement.setAttribute('data-theme', 'light')`);
    await cdp.waitFor("document.querySelector('[data-testid=\"pocket-monaco-editor\"]')?.getAttribute('data-monaco-theme') === 'pocket-light'");

    // 9. Unmount disposes ALL Monaco models & editors with 0 leaks, 0 console/page errors, 0 external CDN requests
    await cdp.evalJson(`document.querySelector('[data-testid="btn-unmount"]').click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"unmounted-state\"]'))");
    const countsAfterUnmount = await cdp.evalJson<{ models: number; editors: number }>(`window.__monacoHarness.getMonacoCounts()`);
    assert.equal(countsAfterUnmount.models, 0, `Expected 0 leaked Monaco models after unmount, got ${countsAfterUnmount.models}`);
    assert.equal(countsAfterUnmount.editors, 0, `Expected 0 leaked Monaco editors after unmount, got ${countsAfterUnmount.editors}`);
    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
    assert.deepEqual(cdp.externalRequests, [], `Unexpected external network requests: ${cdp.externalRequests.join("; ")}`);
  });
});
