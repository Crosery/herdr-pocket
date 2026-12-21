/**
 * Permanent unit, 200-trial PBT, and real Headless Chrome CDP acceptance suite for
 * v0.3.46-beta.1 Track A: Zero-click direct code editing, preview|edit direct switch,
 * local direct write eligibility, path normalization, explicit read-only badges, and
 * PortalTabPane embedded FileViewer header.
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
import { FILES_LIMITS } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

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
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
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

const wbMod = await import("../src/views/WorkbenchView.tsx");
const {
  MAX_EDITABLE_SINGLE_LINE_CHARS,
  evaluateFileEditability,
  reconcileCrossRuntimeMtime,
  resolveViewerReadOnlyReason,
  resolveWorkspaceWritePath,
  shouldAutoEnterDirectEdit,
} = wbMod;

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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-v0346-direct-edit-cdp-"));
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
    const domPreview = await this.evalJson<string>(`(document.body?.innerText || '').slice(0, 400)`).catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)}, body=${JSON.stringify(domPreview)})`,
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
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch {
      // ignore best-effort cleanup
    }
  }
}

describe("v0.3.46-beta.1 Track A: Direct Edit, Path Normalization, Read-Only Badges & Embedded Portal Header", () => {
  test("resolveWorkspaceWritePath normalizes macOS /private aliases, file:// URIs, repeated slashes, and Windows drive-letter/backslashes", () => {
    // macOS /var <-> /private/var and /tmp <-> /private/tmp both directions
    assert.equal(
      resolveWorkspaceWritePath("/private/var/folders/demo/proj/src/app.ts", undefined, "/var/folders/demo/proj"),
      "src/app.ts",
    );
    assert.equal(
      resolveWorkspaceWritePath("/var/folders/demo/proj/src/app.ts", undefined, "/private/var/folders/demo/proj"),
      "src/app.ts",
    );
    assert.equal(
      resolveWorkspaceWritePath("/private/tmp/work/src/a.ts", undefined, "/tmp/work/"),
      "src/a.ts",
    );
    assert.equal(
      resolveWorkspaceWritePath("/tmp/work//src///nested/./a.ts", undefined, "/private/tmp/work"),
      "src/nested/a.ts",
    );

    // file:// URI normalization (Unix & Windows)
    assert.equal(
      resolveWorkspaceWritePath("file:///private/tmp/work/src/index.ts", undefined, "/tmp/work"),
      "src/index.ts",
    );
    assert.equal(
      resolveWorkspaceWritePath("file://localhost/tmp/work/src/index.ts", undefined, "/private/tmp/work"),
      "src/index.ts",
    );
    assert.equal(
      resolveWorkspaceWritePath("file:///c:/Users/demo/proj/src/main.rs", undefined, "C:\\Users\\demo\\proj"),
      "src/main.rs",
    );

    // Windows drive-letter case + backslash normalization
    assert.equal(
      resolveWorkspaceWritePath("c:\\Users\\demo\\proj\\src\\view.tsx", undefined, "C:/Users/demo/proj/"),
      "src/view.tsx",
    );

    // Traversal and external escapes MUST stay blocked (null)
    assert.equal(resolveWorkspaceWritePath("/tmp/work/../outside/secret.ts", undefined, "/tmp/work"), null);
    assert.equal(resolveWorkspaceWritePath("/private/tmp/other/a.ts", undefined, "/tmp/work"), null);
    assert.equal(resolveWorkspaceWritePath("C:\\Users\\demo\\other\\a.ts", undefined, "C:\\Users\\demo\\proj"), null);
    assert.equal(resolveWorkspaceWritePath("file:///etc/hosts", undefined, "/tmp/work"), null);
  });

  test("evaluateFileEditability supports local direct write (agent={undefined}), preserves legacy compat, and explains every read-only case", () => {
    const baseData = { path: "src/app.ts", binary: false, kind: "text" as const, truncated: false, text: "const x = 1;\n" };

    // Legacy compat: hasAgent=false without hasLocalDirectWrite stays read-only
    const legacyNoAgent = evaluateFileEditability({
      hasAgent: false,
      data: baseData,
      text: "const x = 1;\n",
      textComplete: true,
      loadWarning: null,
      tabPath: "/workspace/demo/src/app.ts",
    });
    assert.equal(legacyNoAgent.canEdit, false);
    assert.ok(legacyNoAgent.reason && legacyNoAgent.reason.length > 0);

    // Local direct write enabled for local file:// viewer (agent={undefined})
    const localDirect = evaluateFileEditability({
      hasAgent: false,
      hasLocalDirectWrite: true,
      localWritePath: "/workspace/demo/src/app.ts",
      data: baseData,
      text: "const x = 1;\n",
      textComplete: true,
      loadWarning: null,
      tabPath: "/workspace/demo/src/app.ts",
    });
    assert.equal(localDirect.canEdit, true);
    assert.equal(localDirect.writeTransport, "local");
    assert.equal(localDirect.writePath, "/workspace/demo/src/app.ts");

    // Remote host offline blocks RPC write with explicit Chinese reason
    const offlineRemote = evaluateFileEditability({
      hasAgent: true,
      hostOffline: true,
      hasLocalDirectWrite: false,
      data: baseData,
      text: "const x = 1;\n",
      textComplete: true,
      loadWarning: null,
      tabPath: "src/app.ts",
      agentCwd: "/workspace/demo",
    });
    assert.equal(offlineRemote.canEdit, false);
    assert.match(offlineRemote.reason ?? "", /离线/);

    // Offline host on THIS local machine still allows local direct write
    const offlineLocal = evaluateFileEditability({
      hasAgent: true,
      hostOffline: true,
      hasLocalDirectWrite: true,
      localWritePath: "/workspace/demo/src/app.ts",
      data: baseData,
      text: "const x = 1;\n",
      textComplete: true,
      loadWarning: null,
      tabPath: "src/app.ts",
      agentCwd: "/workspace/demo",
    });
    assert.equal(offlineLocal.canEdit, true);
    assert.equal(offlineLocal.writeTransport, "local");

    // .git internal file blocked with explicit reason
    const dotGit = evaluateFileEditability({
      hasAgent: true,
      data: { path: ".git/HEAD", binary: false, kind: "text", truncated: false, text: "ref: refs/heads/main\n" },
      text: "ref: refs/heads/main\n",
      textComplete: true,
      loadWarning: null,
      tabPath: ".git/HEAD",
      agentCwd: "/workspace/demo",
    });
    assert.equal(dotGit.canEdit, false);
    assert.match(dotGit.reason ?? "", /\.git/);

    // Single line > 128 KB blocked
    const longLine = evaluateFileEditability({
      hasAgent: true,
      data: { path: "min.js", binary: false, kind: "text", truncated: false, text: "a".repeat(MAX_EDITABLE_SINGLE_LINE_CHARS + 8) },
      text: "a".repeat(MAX_EDITABLE_SINGLE_LINE_CHARS + 8),
      textComplete: true,
      loadWarning: null,
      tabPath: "min.js",
      agentCwd: "/workspace/demo",
    });
    assert.equal(longLine.canEdit, false);
    assert.match(longLine.reason ?? "", /超长单行/);

    // shouldAutoEnterDirectEdit truth table
    assert.equal(
      shouldAutoEnterDirectEdit({ canEdit: true, defaultPreview: false, preview: false, isDir: false, userExitedToReadOnly: false }),
      true,
    );
    assert.equal(
      shouldAutoEnterDirectEdit({ canEdit: true, defaultPreview: true, preview: true, isDir: false, userExitedToReadOnly: false }),
      false,
    );
    assert.equal(
      shouldAutoEnterDirectEdit({ canEdit: false, defaultPreview: false, preview: false, isDir: false, userExitedToReadOnly: false }),
      false,
    );
    assert.equal(
      shouldAutoEnterDirectEdit({ canEdit: true, defaultPreview: false, preview: false, isDir: true, userExitedToReadOnly: false }),
      false,
    );
    assert.equal(
      shouldAutoEnterDirectEdit({ canEdit: true, defaultPreview: false, preview: false, isDir: false, userExitedToReadOnly: true }),
      false,
    );

    // P1-3 regression: resolveViewerReadOnlyReason NEVER reports "文件尚未加载完成" for loaded >5MiB HTML, binary/PDF, or offline host
    const oversizedDeferredHtmlReason = resolveViewerReadOnlyReason({
      canEdit: false,
      isViewerLoaded: true,
      isDirView: false,
      hostOffline: false,
      canLocalDirectWrite: false,
      isHtml: true,
      fileSize: FILES_LIMITS.writeMax + 512 * 1024,
      isDirectFetchBinary: false,
      isDirectStreamMedia: false,
      editabilityReason: "文件尚未加载完成",
    });
    assert.match(oversizedDeferredHtmlReason ?? "", /5 MB.*上限/);
    assert.doesNotMatch(oversizedDeferredHtmlReason ?? "", /尚未加载完成/);

    const directPdfReason = resolveViewerReadOnlyReason({
      canEdit: false,
      isViewerLoaded: true,
      isDirView: false,
      hostOffline: false,
      canLocalDirectWrite: false,
      isHtml: false,
      fileSize: 240_000,
      isDirectFetchBinary: true,
      isDirectStreamMedia: false,
      editabilityReason: "文件尚未加载完成",
    });
    assert.match(directPdfReason ?? "", /纯文本或代码/);
    assert.doesNotMatch(directPdfReason ?? "", /尚未加载完成/);

    const offlineLoadedReason = resolveViewerReadOnlyReason({
      canEdit: false,
      isViewerLoaded: true,
      isDirView: false,
      hostOffline: true,
      canLocalDirectWrite: false,
      isHtml: true,
      fileSize: 1024,
      isDirectFetchBinary: false,
      isDirectStreamMedia: false,
      editabilityReason: "文件尚未加载完成",
    });
    assert.match(offlineLoadedReason ?? "", /离线/);

    // P2-1 regression: symmetric 1ms mtime alignment (local-to-rpc and rpc-to-local)
    assert.equal(
      reconcileCrossRuntimeMtime({
        direction: "local-to-rpc",
        expectedMtime: 1_700_000_000_000,
        currentSize: 42,
        probeMtime: 1_700_000_000_001,
        probeSize: 42,
      }),
      1_700_000_000_001,
    );
    assert.equal(
      reconcileCrossRuntimeMtime({
        direction: "rpc-to-local",
        expectedMtime: 1_700_000_000_001,
        currentSize: 42,
        probeMtime: 1_700_000_000_000,
        probeSize: 42,
      }),
      1_700_000_000_000,
    );
    assert.equal(
      reconcileCrossRuntimeMtime({
        direction: "rpc-to-local",
        expectedMtime: 1_700_000_000_001,
        currentSize: 42,
        probeMtime: 1_700_000_000_000,
        probeSize: 99,
      }),
      null,
    );
    assert.equal(
      reconcileCrossRuntimeMtime({
        direction: "rpc-to-local",
        expectedMtime: 1_700_000_000_005,
        currentSize: 42,
        probeMtime: 1_700_000_000_000,
        probeSize: 42,
      }),
      null,
    );
  });

  test("PBT (200 trials): path alias normalization and editability invariants never allow traversal or silent reason-less read-only", () => {
    const gen = makeGen((rng) => {
      const rootVariants = ["/tmp/proj", "/private/tmp/proj", "/var/folders/a/proj", "/private/var/folders/a/proj", "C:\\Users\\demo\\proj", "c:/Users/demo/proj"];
      const cwd = rootVariants[rng.int(0, rootVariants.length - 1)]!;
      const isWin = /^[A-Za-z]:/.test(cwd);
      const escape = rng.bool(0.3);
      const subName = `file_${rng.int(1, 999)}.ts`;
      let tabPath: string;
      if (escape) {
        tabPath = isWin ? `C:/Users/demo/other/${subName}` : `/tmp/other-dir/${subName}`;
      } else if (isWin) {
        const drive = rng.bool(0.5) ? "c:" : "C:";
        const sep = rng.bool(0.5) ? "\\" : "/";
        tabPath = rng.bool(0.25)
          ? `file:///${drive}/Users/demo/proj/src/${subName}`
          : `${drive}${sep}Users${sep}demo${sep}proj${sep}src${sep}${subName}`;
      } else {
        const base = cwd.includes("var")
          ? (rng.bool(0.5) ? "/private/var/folders/a/proj" : "/var/folders/a/proj")
          : (rng.bool(0.5) ? "/private/tmp/proj" : "/tmp/proj");
        tabPath = rng.bool(0.25) ? `file://${base}/src/${subName}` : `${base}//src/./${subName}`;
      }
      const hasAgent = rng.bool(0.7);
      const hasLocalDirectWrite = rng.bool(0.4);
      const hostOffline = rng.bool(0.25);
      const binary = rng.bool(0.15);
      const truncated = rng.bool(0.15);
      return {
        value: { cwd, tabPath, escape, subName, hasAgent, hasLocalDirectWrite, hostOffline, binary, truncated },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ cwd, tabPath, escape, subName, hasAgent, hasLocalDirectWrite, hostOffline, binary, truncated }) => {
        const rel = resolveWorkspaceWritePath(tabPath, undefined, cwd);
        if (escape) {
          assert.equal(rel, null, `External path ${tabPath} must never resolve under ${cwd}`);
        } else {
          assert.equal(rel, `src/${subName}`, `In-workspace path ${tabPath} must normalize to src/${subName}`);
        }

        const elig = evaluateFileEditability({
          hasAgent,
          hasLocalDirectWrite,
          localWritePath: tabPath,
          hostOffline,
          data: { path: tabPath, binary, kind: binary ? "image" : "text", truncated, text: binary ? undefined : "const a = 1;\n" },
          text: binary ? "" : "const a = 1;\n",
          textComplete: !truncated,
          loadWarning: null,
          tabPath,
          agentCwd: cwd,
        });

        // Invariant: read-only MUST ALWAYS carry a non-empty Chinese reason
        if (!elig.canEdit) {
          assert.ok(typeof elig.reason === "string" && elig.reason.trim().length > 0, "Read-only must always carry an explicit reason");
        }
        // Invariant: binaries and truncated files are NEVER editable
        if (binary || truncated) {
          assert.equal(elig.canEdit, false);
        }
        // Invariant: offline remote without local direct write is NEVER editable
        if (hostOffline && !hasLocalDirectWrite) {
          assert.equal(elig.canEdit, false);
        }
      },
      { name: "v0346-direct-edit-pbt", runs: 200 },
    );
  });

  test("real Headless Chrome CDP: zero-click direct Monaco edit, Cmd/Ctrl+S save, clean switch, .md/.html Preview|Edit + split, Read-Only badge, PortalTabPane header, Light/Dark 0-clip & 0-occlusion", async (t) => {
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
      import type { Agent, PortalItem } from "@herdr-pocket/protocol";
      import { PocketModal, ToastProvider } from "./src/components/PocketUI";
      import { FileViewer } from "./src/views/WorkbenchView";
      import { PortalTabPane } from "./src/components/PortalTabPane";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { DEMO_URL, mockApi } from "./src/lib/mock";
      import { ingestPortalStreamEvent } from "./src/lib/portalClient";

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

      const PORTAL_FILE_ITEM: PortalItem = {
        id: "ptl-file-demo-1",
        hostId: "dev-mac",
        agentKey: DEMO_AGENT.key,
        kind: "file",
        title: "index.ts",
        targetPath: "src/index.ts",
        canInteract: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      function seedMockDevices(online: boolean) {
        liveStore.set((prev) => ({
          ...prev,
          hasSnapshot: true,
          devices: {
            ...prev.devices,
            "dev-mac": {
              id: "dev-mac",
              name: "Demo Mac",
              kind: "host",
              online,
              lastSeen: Date.now(),
            },
          },
          agents: {
            ...prev.agents,
            "dev-mac": [DEMO_AGENT],
          },
        }));
      }

      seedMockDevices(true);

      // Seed a >128KB single-line file and a clean Markdown doc into mockApi
      void mockApi.call("dev-mac", "files.write", {
        agent: DEMO_AGENT.key,
        path: "src/minified-huge-line.txt",
        content: "const blob = '" + "x".repeat(140_000) + "';\\n",
        force: true,
      });
      void mockApi.call("dev-mac", "files.write", {
        agent: DEMO_AGENT.key,
        path: "docs/notes.md",
        content: "# Notes\\n\\nDirect edit acceptance markdown preview.\\n\\n- item one\\n- item two\\n",
        force: true,
      });

      // Intercept mockApi.call for >5 MiB deferred HTML & binary PDF fixtures (P1-3 real Chrome verification)
      const origMockCall = mockApi.call.bind(mockApi);
      const HUGE_HTML_DOC = "<!doctype html><html><body><p>" + "H".repeat(5_600_000) + "</p></body></html>";
      const PDF_B64 = btoa("%PDF-1.4\\n1 0 obj<<>>endobj\\n%%EOF\\n");
      mockApi.call = (async (to: string, method: string, params: Record<string, unknown>) => {
        if (method === "portal.bundleHtml" && String(params?.path ?? "") === "docs/huge-report.html") {
          return { html: HUGE_HTML_DOC, title: "huge-report.html" };
        }
        if (method === "files.read" && String(params?.path ?? "") === "docs/spec.pdf") {
          return {
            path: "docs/spec.pdf",
            size: 32,
            mtime: Date.now(),
            binary: true,
            kind: "pdf",
            truncated: false,
            offset: 0,
            bytes: 32,
            base64: PDF_B64,
            mime: "application/pdf",
          };
        }
        return origMockCall(to, method, params);
      }) as typeof mockApi.call;

      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: PORTAL_FILE_ITEM }, "dev-mac");

      type HarnessMode = "file" | "portal";

      function HarnessApp() {
        const [mode, setMode] = useState<HarnessMode>("file");
        const [filePath, setFilePath] = useState<string>("src/index.ts");
        const [fileTitle, setFileTitle] = useState<string>("index.ts");
        const [activePortalId, setActivePortalId] = useState<string | undefined>(undefined);
        const [paletteOpen, setPaletteOpen] = useState(false);
        const [dialogOpen, setDialogOpen] = useState(false);

        useEffect(() => {
          (window as any).__directEditHarness = {
            openFile: (p: string, title?: string) => {
              setMode("file");
              setFilePath(p);
              setFileTitle(title || p.split("/").pop() || p);
            },
            openPortal: () => setMode("portal"),
            setHostOnline: (online: boolean) => seedMockDevices(online),
            setPaletteOpen: (open: boolean) => setPaletteOpen(open),
            setDialogOpen: (open: boolean) => setDialogOpen(open),
            readMockFile: (p: string) =>
              mockApi.call("dev-mac", "files.read", { agent: DEMO_AGENT.key, path: p }),
            setTheme: (theme: "light" | "dark") => {
              document.documentElement.setAttribute("data-theme", theme);
            },
          };
        }, []);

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
              {paletteOpen ? (
                <div className="v3-palette" style={{ position: "fixed", top: 12, left: 12, zIndex: 99, padding: 8, background: "var(--surface-2)", border: "1px solid var(--divider)" }}>
                  <input data-testid="palette-test-input" className="palette-input" defaultValue="cmd" />
                </div>
              ) : null}
              <PocketModal open={dialogOpen} onOpenChange={setDialogOpen} title="测试弹窗">
                <input data-testid="dialog-test-input" className="pk-input" defaultValue="modal" />
              </PocketModal>
              {mode === "file" ? (
                <FileViewer
                  key={filePath}
                  tab={{ path: filePath, title: fileTitle, agentKey: DEMO_AGENT.key }}
                  agent={DEMO_AGENT}
                  active={true}
                />
              ) : (
                <PortalTabPane
                  hostId="dev-mac"
                  agentKey={DEMO_AGENT.key}
                  agent={DEMO_AGENT}
                  activePortalId={activePortalId}
                  onSelectPortalId={(pid) => setActivePortalId(pid)}
                  onExpandModal={() => {}}
                />
              )}
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__v0346_direct_edit_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "v0346-direct-edit-harness",
      resolveId(id) {
        if (id === "/__v0346_direct_edit_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__v0346_direct_edit_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Direct Edit Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__v0346_direct_edit_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__v0346_direct_edit_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(DESKTOP_ROOT, "node_modules", ".vite-test-v0346-direct-edit-"));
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
      await vite.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // ignore best-effort cleanup
      }
    });

    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${port}/__v0346_direct_edit_harness.html`);

    // 1. Opening src/index.ts AUTOMATICALLY enters ready PocketMonacoEditor (ZERO clicks!)
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );

    // Click inside Monaco lines & type directly, then Cmd/Ctrl+S save
    const editorClickPt = await cdp.evalJson<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector('.monaco-editor .view-lines');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.top + 12) };
    })()`);
    assert.ok(editorClickPt, "Monaco .view-lines must be visible and measurable");
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: editorClickPt.x,
      y: editorClickPt.y,
      button: "left",
      clickCount: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: editorClickPt.x,
      y: editorClickPt.y,
      button: "left",
      clickCount: 1,
    });
    await cdp.send("Input.insertText", { text: "// direct-edit-ok\n" });

    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') !== null`);
    const isMac = process.platform === "darwin";
    await cdp.dispatchShortcut("s", "KeyS", isMac ? 4 : 2);
    await cdp.waitFor(`document.querySelector('.file-head-dirty-pill') === null`);

    const savedRead = await cdp.evalJson<{ text?: string }>(
      `window.__directEditHarness.readMockFile('src/index.ts')`,
    );
    assert.ok(savedRead.text?.includes("// direct-edit-ok"), "Cmd/Ctrl+S must persist typed edit to files.write");

    // 2. Switching to package.json resets draft cleanly and opens directly in Monaco
    await cdp.evalJson(`window.__directEditHarness.openFile('package.json', 'package.json')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"][data-monaco-lang="json"]') !== null`,
    );
    const jsonDirty = await cdp.evalJson<boolean>(`document.querySelector('.file-head-dirty-pill') !== null`);
    assert.equal(jsonDirty, false, "Switching files must reset dirty state cleanly");
    const jsonEditorText = await cdp.evalJson<string>(
      `document.querySelector('.monaco-editor .view-lines')?.textContent ?? ''`,
    );
    assert.equal(jsonEditorText.includes("direct-edit-ok"), false, "Previous file draft must not leak into next file");

    // 3. Previewable docs/notes.md defaults to Preview with ONLY [预览 | 编辑] (no read-only 源码 wall) + split preview
    await cdp.evalJson(`window.__directEditHarness.openFile('docs/notes.md', 'notes.md')`);
    await cdp.waitFor(`document.querySelector('.viewer-md') !== null`);
    const mdButtons = await cdp.evalJson<string[]>(
      `Array.from(document.querySelectorAll('.viewer-head .segmented button')).map((b) => (b.textContent || '').trim())`,
    );
    assert.deepEqual(mdButtons, ["预览", "编辑"], "Editable Markdown must show streamlined [预览 | 编辑] without 3-state read-only wall");

    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('.viewer-head .segmented button')).find((b) => b.textContent?.trim() === '编辑');
      btn?.click();
    })()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );
    await cdp.evalJson(`document.querySelector('[data-testid="md-split-preview-toggle"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="md-split-preview-pane"]') !== null`);

    // 4. Previewable HTML file defaults to Preview with [预览 | 编辑], clicking 编辑 enters Monaco directly
    await cdp.evalJson(`window.__directEditHarness.openFile('docs/external-delivery-sequence.html', 'external-delivery-sequence.html')`);
    await cdp.waitFor(`document.querySelector('.viewer-head .segmented') !== null`);
    const htmlButtons = await cdp.evalJson<string[]>(
      `Array.from(document.querySelectorAll('.viewer-head .segmented button')).map((b) => (b.textContent || '').trim())`,
    );
    assert.deepEqual(htmlButtons, ["预览", "编辑"], "Editable HTML must show streamlined [预览 | 编辑]");
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('.viewer-head .segmented button')).find((b) => b.textContent?.trim() === '编辑');
      btn?.click();
    })()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );

    // 5. Read-only >128KB single-line file degrades to VirtualizedCodeViewer with explicit 只读 badge + footer reason
    await cdp.evalJson(`window.__directEditHarness.openFile('src/minified-huge-line.txt', 'minified-huge-line.txt')`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-readonly-badge"]') !== null`);
    const roInfo = await cdp.evalJson<{ badgeText: string; badgeTitle: string; footerText: string; hasMonaco: boolean }>(`({
      badgeText: (document.querySelector('[data-testid="file-readonly-badge"]')?.textContent || '').trim(),
      badgeTitle: document.querySelector('[data-testid="file-readonly-badge"]')?.getAttribute('title') || '',
      footerText: (document.querySelector('[data-testid="cv-readonly-badge"]')?.textContent || '').trim(),
      hasMonaco: document.querySelector('[data-testid="pocket-monaco-editor"]') !== null,
    })`);
    assert.equal(roInfo.hasMonaco, false, "Read-only >128KB single-line file must degrade to VirtualizedCodeViewer");
    assert.equal(roInfo.badgeText, "只读");
    assert.match(roInfo.badgeTitle, /超长单行/);
    assert.match(roInfo.footerText, /只读.*超长单行/);

    // 6. Offline remote host shows explicit 只读 badge with 离线 reason
    await cdp.evalJson(`window.__directEditHarness.setHostOnline(false); window.__directEditHarness.openFile('src/auth/callback.ts', 'callback.ts');`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-readonly-badge"]') !== null`);
    const offlineRoTitle = await cdp.evalJson<string>(
      `document.querySelector('[data-testid="file-readonly-badge"]')?.getAttribute('title') || ''`,
    );
    assert.match(offlineRoTitle, /离线/, "Offline remote file must explicitly show offline read-only reason");
    await cdp.evalJson(`window.__directEditHarness.setHostOnline(true)`);

    // 7. PortalTabPane embedded FileViewer wires onHeadState -> renders portal-file-head with preview|edit toggle & save button
    await cdp.evalJson(`window.__directEditHarness.openPortal()`);
    await cdp.waitFor(`document.querySelectorAll('.portal-tab-pill').length >= 2`);
    await cdp.evalJson(`(() => {
      const pill = Array.from(document.querySelectorAll('.portal-tab-pill')).find((el) =>
        (el.textContent || '').includes('external-delivery-sequence.html'),
      );
      pill?.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-testid="portal-file-head"]') !== null`);
    await cdp.waitFor(`document.querySelector('[data-testid="portal-file-head"] .v3-mode-switch') !== null`);
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('[data-testid="portal-file-head"] .v3-mode-switch button')).find(
        (b) => b.textContent?.trim() === '编辑',
      );
      btn?.click();
    })()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );
    const portalHeadRect = await cdp.evalJson<{ saveVisible: boolean; width: number; height: number }>(`(() => {
      const head = document.querySelector('[data-testid="portal-file-head"]');
      const saveBtn = document.querySelector('[data-testid="portal-file-save-btn"]');
      const r = head?.getBoundingClientRect();
      return { saveVisible: Boolean(saveBtn), width: r?.width ?? 0, height: r?.height ?? 0 };
    })()`);
    assert.equal(portalHeadRect.saveVisible, true, "PortalTabPane embedded file header must render save button in edit mode");
    assert.ok(portalHeadRect.width > 0 && portalHeadRect.height > 0);

    // 8. P1-2 real Chrome focus-theft regression: .v3-palette and .pk-dialog (PocketModal) open MUST NOT lose focus to Monaco
    await cdp.evalJson(`window.__directEditHarness.setPaletteOpen(true)`);
    await cdp.waitFor(`document.querySelector('[data-testid="palette-test-input"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="palette-test-input"]')?.focus()`);
    await cdp.evalJson(`window.__directEditHarness.openFile('src/auth/callback.ts', 'callback.ts')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );
    const activeWithPalette = await cdp.evalJson<string>(
      `document.activeElement?.getAttribute?.('data-testid') || document.activeElement?.className || ''`,
    );
    assert.equal(activeWithPalette, "palette-test-input", "Auto-entering Monaco must NEVER steal focus from open .v3-palette");
    await cdp.evalJson(`window.__directEditHarness.setPaletteOpen(false)`);

    await cdp.evalJson(`window.__directEditHarness.setDialogOpen(true)`);
    await cdp.waitFor(`document.querySelector('[data-testid="dialog-test-input"]') !== null`);
    await cdp.evalJson(`document.querySelector('[data-testid="dialog-test-input"]')?.focus()`);
    await cdp.evalJson(`window.__directEditHarness.openFile('src/index.ts', 'index.ts')`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );
    const activeInDialog = await cdp.evalJson<boolean>(
      `Boolean(document.activeElement?.closest?.('.pk-dialog'))`,
    );
    assert.equal(activeInDialog, true, "Auto-entering Monaco must NEVER steal focus from open .pk-dialog");
    await cdp.evalJson(`window.__directEditHarness.setDialogOpen(false)`);

    // 9. P1-3 real Chrome regression: >5 MiB deferred HTML & binary PDF show exact read-only reason (NEVER "文件尚未加载完成")
    await cdp.evalJson(`window.__directEditHarness.openFile('docs/huge-report.html', 'huge-report.html')`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-readonly-badge"]') !== null`);
    const hugeHtmlRoTitle = await cdp.evalJson<string>(
      `document.querySelector('[data-testid="file-readonly-badge"]')?.getAttribute('title') || ''`,
    );
    assert.match(hugeHtmlRoTitle, /5 MB.*上限/, "Loaded >5 MiB deferred HTML must report size limit reason");
    assert.doesNotMatch(hugeHtmlRoTitle, /尚未加载完成/);

    await cdp.evalJson(`window.__directEditHarness.openFile('docs/spec.pdf', 'spec.pdf')`);
    await cdp.waitFor(`document.querySelector('[data-testid="file-readonly-badge"]') !== null`);
    const pdfRoTitle = await cdp.evalJson<string>(
      `document.querySelector('[data-testid="file-readonly-badge"]')?.getAttribute('title') || ''`,
    );
    assert.match(pdfRoTitle, /纯文本或代码/, "Loaded binary PDF must report non-text read-only reason");
    assert.doesNotMatch(pdfRoTitle, /尚未加载完成/);

    // 10. P2-2 real Chrome regression: PortalTabPane dirty state at 360px narrow viewport has 0 clipping & 0 occlusion
    await cdp.evalJson(`window.__directEditHarness.openPortal()`);
    await cdp.waitFor(`document.querySelector('[data-testid="portal-file-head"] .v3-mode-switch') !== null`);
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('[data-testid="portal-file-head"] .v3-mode-switch button')).find(
        (b) => b.textContent?.trim() === '编辑',
      );
      btn?.click();
    })()`);
    await cdp.waitFor(
      `document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`,
    );
    const portalEditClickPt = await cdp.evalJson<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector('.monaco-editor .view-lines');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + 20), y: Math.round(r.top + 12) };
    })()`);
    assert.ok(portalEditClickPt, "Portal Monaco .view-lines must be clickable");
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: portalEditClickPt.x,
      y: portalEditClickPt.y,
      button: "left",
      clickCount: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: portalEditClickPt.x,
      y: portalEditClickPt.y,
      button: "left",
      clickCount: 1,
    });
    await cdp.send("Input.insertText", { text: "<!-- dirty -->" });
    await cdp.waitFor(`document.querySelector('[data-testid="portal-file-dirty-pill"]') !== null`);

    // Light & Dark theme + wide (1280x800), medium (520x720), and narrow dirty 360x720 0-clipping & 0-occlusion hit-test
    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`window.__directEditHarness.setTheme('${theme}')`);
      for (const [w, h] of [[1280, 800], [520, 720], [360, 720]] as const) {
        await cdp.setViewport(w, h);
        const geo = await cdp.evalJson<{ clipped: string[]; occluded: string[]; saveClipped: boolean }>(`(() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const head = document.querySelector('[data-testid="portal-file-head"]');
          const headRect = head?.getBoundingClientRect();
          const clipped = [];
          const occluded = [];
          let saveClipped = false;
          const btns = Array.from(document.querySelectorAll('.portal-file-head button, .pocket-monaco-status button'));
          for (const btn of btns) {
            const r = btn.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            const inHead = Boolean(btn.closest('.portal-file-head'));
            if (
              r.left < -0.5 ||
              r.top < -0.5 ||
              r.right > vw + 0.5 ||
              r.bottom > vh + 0.5 ||
              (inHead && headRect && (r.left < headRect.left - 0.5 || r.right > headRect.right + 0.5))
            ) {
              clipped.push((btn.textContent || btn.getAttribute('aria-label') || 'btn').trim());
              if (btn.getAttribute('data-testid') === 'portal-file-save-btn') saveClipped = true;
              continue;
            }
            const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
            const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== btn && !btn.contains(hit))) {
              occluded.push((btn.textContent || btn.getAttribute('aria-label') || 'btn').trim());
            }
          }
          return { clipped, occluded, saveClipped };
        })()`);
        assert.equal(geo.saveClipped, false, `Save button must not clip at ${theme} @ ${w}x${h}`);
        assert.deepEqual(geo.clipped, [], `Zero clipped controls in ${theme} @ ${w}x${h}`);
        assert.deepEqual(geo.occluded, [], `Zero occluded controls in ${theme} @ ${w}x${h}`);
      }
    }

    assert.deepEqual(cdp.pageErrors, [], `Zero uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Zero console errors: ${cdp.consoleErrors.join("; ")}`);
  });
});
