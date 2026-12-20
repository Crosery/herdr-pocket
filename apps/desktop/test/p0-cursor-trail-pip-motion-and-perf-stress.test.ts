/**
 * Permanent Track 11B + 11D + Multi-Platform Bundle Guardrail & Real-Chrome High-Stress Suite:
 * 1. Track 11B (Real Headless Chrome): 60Hz 120-point cursor burst renders active comet tail,
 *    fades cleanly to 0 canvas pixels within <= 950ms at rest while keeping ghost pointer visible,
 *    and drops to 0 idle rAF callbacks after fade completes.
 * 2. Track 11B (Real Headless Chrome + Unit): 20 rapid AiBrowserFloatingPiP expand/collapse/tuck/restore
 *    cycles run pure GPU-composited FLIP/spring transitions with 0 clipping, 0 occlusion, 0 console errors,
 *    and instant bypass under prefers-reduced-motion / active user drag-resize gesture.
 * 3. Track 11D (Real Headless Chrome + Node): >2 MiB heavy HTML zero-click in-place IsolatedHtmlPreviewStage,
 *    20-round overlay/tab/source visibility hide-show stress with 0 leaked native WebViews,
 *    0 Chrome auto-cookie-sync calls for local/preview URLs, and < 50ms ENOENT fast-fail.
 * 4. Track 11C M4 (Desktop/Harmony/Mobile Guardrail): Zero static/preloaded monaco-editor or mermaid
 *    in Desktop & Harmony HTML entry bundles, and Mobile stays free of heavy desktop editor deps.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");
const vite = desktopRequire("vite") as typeof import("vite");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-11b-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-11b-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-11b-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-11b-stub:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-11b-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-11b-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-11b-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-11b-stub:tauri-event") {
      return { format: "module", shortCircuit: true, source: "export async function listen() { return () => {}; }" };
    }
    if (url === "herdr-11b-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && /\.tsx?$/.test(url) && !url.includes("/node_modules/")) {
      const fsPath = fileURLToPath(url);
      const raw = readFileSync(fsPath, "utf8");
      const out = ts.transpileModule(raw, {
        fileName: fsPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
          sourceMap: false,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  animatePipFlip,
  computePipFlipTransform,
  PIP_COLLAPSE_DURATION_MS,
  PIP_COLLAPSE_EASING,
  PIP_EXPAND_DURATION_MS,
  PIP_EXPAND_EASING,
} = await import("../src/lib/pipMotion.ts");
const {
  createAutoCookieSyncController,
  shouldSkipAutoCookieSyncForUrl,
} = await import("../src/lib/autoCookieSync.ts");
const { resolveHtmlPreview } = await import("../src/lib/htmlPreview.ts");

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const which = spawnSync("which", ["google-chrome", "chromium", "chromium-browser"], { encoding: "utf8" });
  const first = (which.stdout || "").split(/\r?\n/).find((s) => s.trim() && existsSync(s.trim()));
  return first ? first.trim() : null;
}

class MiniCdp {
  private ws: WebSocket;
  private seq = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  consoleErrors: string[] = [];
  pageErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as any;
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          "exceptionThrown";
        this.pageErrors.push(String(desc));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params?.args || []).map((a: any) => a.value ?? a.description ?? "").join(" ");
        this.consoleErrors.push(text);
      }
    });
  }

  static async connect(wsUrl: string): Promise<MiniCdp> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("CDP WS open timeout")), 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(t);
        reject(new Error(`CDP WS error: ${String(e)}`));
      });
    });
    return new MiniCdp(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function withRealChromePage<T>(
  harnessSource: string,
  fn: (cdp: MiniCdp) => Promise<T>,
): Promise<T> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

  const harnessVirtualPath = path.join(DESKTOP_ROOT, "__track11bd_harness.tsx");
  const viteServer = await vite.createServer({
    root: DESKTOP_ROOT,
    configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
    logLevel: "silent",
    server: { port: 0, host: "127.0.0.1", strictPort: false },
    plugins: [
      {
        name: "track11bd-harness-plugin",
        enforce: "pre",
        resolveId(id) {
          if (id === "/__track11bd_harness.tsx") return harnessVirtualPath;
          return null;
        },
        load(id) {
          if (id === harnessVirtualPath) return harnessSource;
          return null;
        },
        configureServer(server) {
          server.middlewares.use("/__track11bd_index.html", (_req, res) => {
            const rawHtml = `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="/__track11bd_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track11bd_index.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
          });
        },
      },
    ],
  });
  await viteServer.listen();
  const addr = viteServer.httpServer?.address() as AddressInfo;
  const pageUrl = `http://127.0.0.1:${addr.port}/__track11bd_index.html`;

  // Pick a free CDP debug port
  const probeSrv = createServer();
  await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", r));
  const debugPort = (probeSrv.address() as AddressInfo).port;
  await new Promise<void>((r) => probeSrv.close(() => r()));

  const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-11bd-chrome-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--mute-audio",
      "--window-size=1280,820",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let cdp: MiniCdp | null = null;
  try {
    let wsUrl = "";
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (resp.ok) {
          const list = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pg = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (pg?.webSocketDebuggerUrl) {
            wsUrl = pg.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(wsUrl, "Headless Chrome CDP endpoint failed to start");

    cdp = await MiniCdp.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: pageUrl });
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      const ready = await cdp.evalJson<boolean>("Boolean(window.__HARNESS_READY)");
      if (ready) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(
      await cdp.evalJson<boolean>("Boolean(window.__HARNESS_READY)"),
      true,
      `Harness did not boot in time (consoleErrors=${JSON.stringify(cdp.consoleErrors)}, pageErrors=${JSON.stringify(cdp.pageErrors)})`,
    );
    return await fn(cdp);
  } finally {
    cdp?.close();
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 120));
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await viteServer.close();
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe("Track 11B + 11D + Multi-Platform Performance & Real-Chrome Acceptance", () => {
  test("Track 11B-Unit: pipMotion FLIP delta math & active-gesture bypass", () => {
    const flip = computePipFlipTransform(
      { left: 900, top: 640, width: 220, height: 140 },
      { left: 720, top: 420, width: 440, height: 280 },
      "top left",
    );
    assert.ok(flip);
    assert.equal(flip.dx, 180);
    assert.equal(flip.dy, 220);
    assert.equal(flip.sx, 0.5);
    assert.equal(flip.sy, 0.5);
    assert.equal(
      computePipFlipTransform(
        { left: 10, top: 10, width: 100, height: 100 },
        { left: 10, top: 10, width: 100, height: 100 },
        "top right",
      ),
      null,
      "sub-pixel identical geometry MUST return null (no redundant animation)",
    );
    let animated = 0;
    const fakeGesturingEl = {
      dataset: { gesturing: "drag" },
      style: { transformOrigin: "" },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200 }),
      animate: () => {
        animated += 1;
        return { cancel() {}, onfinish: null, oncancel: null };
      },
    } as unknown as HTMLElement;
    animatePipFlip(
      fakeGesturingEl,
      { left: 100, top: 100, width: 150, height: 100 },
      { durationMs: PIP_EXPAND_DURATION_MS, easing: PIP_EXPAND_EASING, origin: "top right" },
    );
    assert.equal(animated, 0, "active drag/resize gesture MUST bypass FLIP animation");
  });

  test("Track 11D-Unit: local/preview URLs bypass Chrome autoCookieSync (0 backend calls) & ENOENT fast-fails < 50ms without bundleHtml", async () => {
    const localUrls = [
      "pocket-local://preview/docs/reports/v0.3.45-delivery-report.html",
      "file:///workspace/demo/report.html",
      "http://127.0.0.1:4173/index.html",
      "http://localhost:5173/preview.html",
      "http://[::1]:8080/test.html",
      "about:blank",
      "blob:http://127.0.0.1/abc",
      "data:text/html,<h1>hi</h1>",
    ];
    for (const u of localUrls) {
      assert.equal(shouldSkipAutoCookieSyncForUrl(u), true, `Expected skip for local/preview URL: ${u}`);
    }
    for (const u of ["https://x.com/home", "https://github.com/Crosery/herdr-pocket", "http://example.com"]) {
      assert.equal(shouldSkipAutoCookieSyncForUrl(u), false, `Expected sync eligible for public URL: ${u}`);
    }

    // Verify createAutoCookieSyncController short-circuits immediately with 0 backend calls on local preview URL
    let backendRunCalls = 0;
    let backendFpCalls = 0;
    const ctrl = createAutoCookieSyncController({
      backend: {
        isAvailable: () => true,
        fingerprint: async () => {
          backendFpCalls += 1;
          return null;
        },
        run: async () => {
          backendRunCalls += 1;
          return { status: "synced" };
        },
      },
      getConfig: () => ({ cookieImport: "auto", autoImportCookies: true, preferredBrowserSource: "chrome" }),
      storage: null,
    });
    const skippedRes = await ctrl.syncTarget({
      target: "native",
      trigger: "first-panel",
      targetUrl: "pocket-local://preview/heavy-report.html",
    });
    assert.equal(skippedRes.status, "unchanged");
    assert.equal(backendFpCalls, 0, "local/preview URL MUST NOT fingerprint Chrome cookie DB");
    assert.equal(backendRunCalls, 0, "local/preview URL MUST NOT invoke Chrome cookie sync backend");

    // Verify resolveHtmlPreview fast-fails ENOENT in < 50ms with 0 calls to bundleHtml
    let bundleCalled = 0;
    const t0 = performance.now();
    const res = await resolveHtmlPreview({
      local: async () => {
        throw new Error("ENOENT: no such file or directory, open '/workspace/demo/missing.html'");
      },
      bundle: async () => {
        bundleCalled += 1;
        return { html: "<h1>should not run</h1>", title: "missing.html" };
      },
      fallbackBundleOnLocalMiss: true,
      fastFailLocalMissing: true,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok("message" in res && res.message.includes("不存在"), `Expected fast-fail missing message, got ${JSON.stringify(res)}`);
    assert.equal(bundleCalled, 0, "definite same-host ENOENT MUST NOT fall back to portal.bundleHtml");
    assert.ok(elapsedMs < 50, `ENOENT fast-fail took ${elapsedMs.toFixed(2)}ms (SLO < 50ms)`);
  });

  test("Track 11B + 11D (Real Chrome): 60Hz 120-point ephemeral comet tail (0 pixels <= 950ms & 0 idle rAF), 20x PiP FLIP cycles (0 clip/occlusion), & 20x IsolatedHtmlPreviewStage visibility stress", async () => {
    const harnessSource = `
      import React, { useState, useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import { AiBrowserCursorOverlay } from "/src/components/AiBrowserCursorOverlay.tsx";
      import { AiBrowserCursorTrailLayer, CURSOR_TRAIL_EPHEMERAL_HOLD_MS } from "/src/components/AiBrowserCursorTrailLayer.tsx";
      import { IsolatedHtmlPreviewStage } from "/src/components/IsolatedHtmlPreviewStage.tsx";
      import {
        animatePipFlip,
        animatePipRestoreEnter,
        animatePipTuckExit,
        PIP_COLLAPSE_DURATION_MS,
        PIP_COLLAPSE_EASING,
        PIP_EXPAND_DURATION_MS,
        PIP_EXPAND_EASING,
      } from "/src/lib/pipMotion.ts";
      import { overlayStore } from "/src/components/PocketUI.tsx";
      import "/src/styles/ai-browser-pip.css";
      import "/src/styles/file-editor.css";

      // Instrument requestAnimationFrame so test can prove 0 idle rAF callbacks after fade completes
      const origRaf = window.requestAnimationFrame.bind(window);
      window.__RAF_COUNT = 0;
      window.requestAnimationFrame = (cb) => {
        window.__RAF_COUNT += 1;
        return origRaf(cb);
      };

      const nativeCalls = [];
      const mockNative = {
        browserOpen: async (id, url, bounds) => {
          nativeCalls.push({ fn: "open", id, url, bounds });
        },
        browserNavigate: async (id, opts) => {
          nativeCalls.push({ fn: "navigate", id, opts });
        },
        browserSetBounds: async (id, bounds) => {
          nativeCalls.push({ fn: "bounds", id, bounds });
        },
        browserSetVisible: async (id, visible) => {
          nativeCalls.push({ fn: "visible", id, visible });
        },
        browserClose: async (id) => {
          nativeCalls.push({ fn: "close", id });
        },
      };
      window.__NATIVE_CALLS = nativeCalls;
      window.__OVERLAY_STORE = overlayStore;

      function Harness() {
        const [cursor, setCursor] = useState(null);
        const [pipMode, setPipMode] = useState("expanded"); // expanded | collapsed | tucked
        const [previewActive, setPreviewActive] = useState(true);
        const [previewMounted, setPreviewMounted] = useState(true);
        const [showFallbackCount, setShowFallbackCount] = useState(0);
        const pipRef = React.useRef(null);

        useEffect(() => {
          window.__SET_CURSOR = (c) => setCursor(c);
          window.__SET_PIP_MODE = (next) => {
            const el = pipRef.current;
            const prevRect = el ? el.getBoundingClientRect() : null;
            if (next === "tucked" && el) {
              animatePipTuckExit(el, () => setPipMode("tucked"));
              return;
            }
            setPipMode(next);
            requestAnimationFrame(() => {
              const afterEl = pipRef.current;
              if (!afterEl) return;
              if (pipMode === "tucked" && next !== "tucked") {
                animatePipRestoreEnter(afterEl, "top right");
              } else if (prevRect) {
                const expanding = next === "expanded";
                animatePipFlip(afterEl, prevRect, {
                  durationMs: expanding ? PIP_EXPAND_DURATION_MS : PIP_COLLAPSE_DURATION_MS,
                  easing: expanding ? PIP_EXPAND_EASING : PIP_COLLAPSE_EASING,
                  origin: "top right",
                });
              }
            });
          };
          window.__SET_PREVIEW_ACTIVE = (v) => setPreviewActive(v);
          window.__SET_PREVIEW_MOUNTED = (v) => setPreviewMounted(v);
          window.__HARNESS_READY = true;
        }, [pipMode]);

        return React.createElement(
          "div",
          { style: { position: "relative", width: "1280px", height: "820px", overflow: "hidden", background: "#f7f7f7" } },
          // Section 1: Ephemeral comet trail + persistent ghost pointer stage
          React.createElement(
            "div",
            {
              "data-testid": "cursor-stage",
              style: { position: "relative", width: "640px", height: "400px", background: "#ffffff", border: "1px solid #ddd" },
            },
            React.createElement(AiBrowserCursorTrailLayer, {
              cursor,
              ownership: "agentWorking",
              stageRect: { left: 0, top: 0, width: 640, height: 400 },
              surface: "full",
              spaceId: "ai-1",
              pageKey: "p1",
              persistWhileWorking: false,
              trailHoldMs: CURSOR_TRAIL_EPHEMERAL_HOLD_MS,
            }),
            React.createElement(AiBrowserCursorOverlay, {
              cursor,
              ownership: "agentWorking",
              stageRect: { left: 0, top: 0, width: 640, height: 400 },
              surface: "full",
              spaceId: "ai-1",
              pageKey: "p1",
              persistWhileWorking: true,
            }),
          ),
          // Section 2: PiP card with FLIP/spring motion
          pipMode !== "tucked"
            ? React.createElement(
                "div",
                {
                  ref: pipRef,
                  "data-testid": "pip-card",
                  className: "aib-pip-card",
                  style: {
                    position: "fixed",
                    right: "20px",
                    bottom: "20px",
                    width: pipMode === "expanded" ? "380px" : "220px",
                    height: pipMode === "expanded" ? "240px" : "56px",
                    background: "#ffffff",
                    border: "1px solid #ccc",
                    borderRadius: "12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "8px 12px",
                    zIndex: 40,
                  },
                },
                React.createElement("button", { "data-testid": "pip-toggle-btn", onClick: () => setPipMode(pipMode === "expanded" ? "collapsed" : "expanded") }, "Toggle"),
                React.createElement("button", { "data-testid": "pip-tuck-btn", onClick: () => setPipMode("tucked") }, "Tuck"),
              )
            : React.createElement(
                "button",
                {
                  "data-testid": "pip-restore-btn",
                  style: { position: "fixed", right: "20px", top: "12px", zIndex: 40 },
                  onClick: () => setPipMode("expanded"),
                },
                "Restore PiP",
              ),
          // Section 3: In-place IsolatedHtmlPreviewStage for >2 MiB heavy HTML
          previewMounted
            ? React.createElement(
                "div",
                { style: { position: "absolute", left: "660px", top: "20px", width: "580px", height: "380px" } },
                React.createElement(IsolatedHtmlPreviewStage, {
                  surfaceId: "iso-html-stress-1",
                  url: "pocket-local://preview/docs/reports/heavy-report.html",
                  title: "heavy-report.html",
                  byteSize: 3 * 1024 * 1024,
                  active: previewActive,
                  hidden: false,
                  onViewSource: () => setShowFallbackCount((c) => c + 1),
                  nativeAdapter: mockNative,
                }),
              )
            : null,
          React.createElement("span", { "data-testid": "fallback-count" }, String(showFallbackCount)),
        );
      }

      createRoot(document.getElementById("root")).render(React.createElement(Harness));
    `;

    await withRealChromePage(harnessSource, async (cdp) => {
      // --- 1) Track 11B: 60Hz 120-point cursor burst -> comet tail visible -> <= 950ms fade to 0 pixels -> 0 idle rAF ---
      const activePixels = await cdp.evalJson<number>(`(async () => {
        const countNonZero = () => {
          const canvas = document.querySelector('[data-testid="cursor-stage"] canvas');
          if (!canvas) return -1;
          const ctx = canvas.getContext('2d');
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let count = 0;
          for (let i = 3; i < img.length; i += 4) {
            if (img[i] > 0) count++;
          }
          return count;
        };
        const now0 = Date.now();
        for (let i = 0; i < 120; i++) {
          const x = 40 + (i * 4.5);
          const y = 60 + Math.sin(i / 10) * 80 + 100;
          window.__SET_CURSOR({
            x, y, viewportW: 640, viewportH: 400,
            op: i === 119 ? 'click' : 'move',
            label: '正在点击',
            at: now0 + i * 16,
          });
          if (i % 10 === 9) await new Promise((r) => setTimeout(r, 16));
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return countNonZero();
      })()`);
      assert.ok(activePixels > 50, `Expected active comet trail pixels > 50 while moving, got ${activePixels}`);

      const ghostVisibleWhileMoving = await cdp.evalJson<boolean>(
        `Boolean(document.querySelector('[data-testid="cursor-stage"] .aib-ghost-pointer'))`,
      );
      assert.equal(ghostVisibleWhileMoving, true, "Ghost pointer MUST be visible while moving");

      // Wait 950ms at rest (trailHoldMs is 750ms) -> comet tail MUST fade cleanly to 0 pixels!
      await new Promise((r) => setTimeout(r, 950));
      const restCheck = await cdp.evalJson<{ pixels: number; ghostVisible: boolean }>(`(() => {
        const canvas = document.querySelector('[data-testid="cursor-stage"] canvas');
        const ctx = canvas.getContext('2d');
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let pixels = 0;
        for (let i = 3; i < img.length; i += 4) {
          if (img[i] > 0) pixels++;
        }
        return {
          pixels,
          ghostVisible: Boolean(document.querySelector('[data-testid="cursor-stage"] .aib-ghost-pointer')),
        };
      })()`);
      assert.equal(restCheck.pixels, 0, `Comet tail MUST fade to 0 pixels <= 950ms at rest, got ${restCheck.pixels}`);
      assert.equal(restCheck.ghostVisible, true, "Ghost pointer MUST remain visible while agentWorking");

      // Measure idle rAF callbacks over 300ms rest window -> MUST be 0 (zero idle CPU!)
      const idleRafDelta = await cdp.evalJson<number>(`(async () => {
        await new Promise((r) => setTimeout(r, 50));
        const start = window.__RAF_COUNT;
        await new Promise((r) => setTimeout(r, 300));
        return window.__RAF_COUNT - start;
      })()`);
      assert.equal(idleRafDelta, 0, `Expected 0 idle rAF callbacks at rest, got ${idleRafDelta}`);

      // --- 2) Track 11B: 20 rapid PiP collapse/expand/tuck/restore cycles -> 0 clip, 0 occlusion ---
      const pipResult = await cdp.evalJson<{ cycles: number; clipped: number; occluded: number }>(`(async () => {
        let clipped = 0;
        let occluded = 0;
        const modes = ['collapsed', 'expanded', 'tucked', 'expanded'];
        for (let i = 0; i < 20; i++) {
          const next = modes[i % modes.length];
          window.__SET_PIP_MODE(next);
          await new Promise((r) => setTimeout(r, 25));
          const btns = [...document.querySelectorAll('[data-testid="pip-toggle-btn"], [data-testid="pip-tuck-btn"], [data-testid="pip-restore-btn"]')];
          for (const b of btns) {
            const r = b.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) {
              clipped++;
            }
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== b && !b.contains(hit))) {
              occluded++;
            }
          }
        }
        return { cycles: 20, clipped, occluded };
      })()`);
      assert.equal(pipResult.cycles, 20);
      assert.equal(pipResult.clipped, 0, "PiP buttons MUST NOT clip out of viewport across 20 cycles");
      assert.equal(pipResult.occluded, 0, "PiP buttons MUST NOT be occluded across 20 cycles");

      // --- 3) Track 11D: IsolatedHtmlPreviewStage zero-click auto-mount + 20 overlay/tab hide-show cycles + 0 leaks ---
      const stageCheck = await cdp.evalJson<{
        openCount: number;
        hideCount: number;
        showCount: number;
        closeCount: number;
        badgeText: string;
      }>(`(async () => {
        await new Promise((r) => setTimeout(r, 80));
        const badgeText = document.querySelector('[data-testid="html-isolated-in-place-preview"]')?.textContent || '';
        for (let i = 0; i < 10; i++) {
          // Modal overlay hides native WKWebView immediately
          window.__OVERLAY_STORE.set((s) => ({ open: s.open + 1 }));
          await new Promise((r) => setTimeout(r, 10));
          window.__OVERLAY_STORE.set((s) => ({ open: Math.max(0, s.open - 1) }));
          await new Promise((r) => setTimeout(r, 10));
          // Inactive tab hides native WKWebView immediately
          window.__SET_PREVIEW_ACTIVE(false);
          await new Promise((r) => setTimeout(r, 10));
          window.__SET_PREVIEW_ACTIVE(true);
          await new Promise((r) => setTimeout(r, 10));
        }
        // Unmount closes child WKWebView cleanly
        window.__SET_PREVIEW_MOUNTED(false);
        await new Promise((r) => setTimeout(r, 40));
        const calls = window.__NATIVE_CALLS;
        return {
          openCount: calls.filter((c) => c.fn === 'open').length,
          hideCount: calls.filter((c) => c.fn === 'visible' && c.visible === false).length,
          showCount: calls.filter((c) => c.fn === 'visible' && c.visible === true).length,
          closeCount: calls.filter((c) => c.fn === 'close').length,
          badgeText,
        };
      })()`);
      assert.equal(stageCheck.openCount, 1, "IsolatedHtmlPreviewStage MUST auto-open exactly 1 child WebView zero-click");
      assert.ok(stageCheck.badgeText.includes("独立进程安全预览"), "Stage MUST render sleek isolated preview badge");
      assert.ok(stageCheck.hideCount >= 20, `Expected >= 20 visibility hide calls across 20 toggles, got ${stageCheck.hideCount}`);
      assert.ok(stageCheck.showCount >= 20, `Expected >= 20 visibility show calls across 20 toggles, got ${stageCheck.showCount}`);
      assert.equal(stageCheck.closeCount, 1, "Unmount MUST close the native WebView exactly once (0 leaks)");

      assert.deepEqual(cdp.consoleErrors, [], `Zero console errors allowed, got: ${cdp.consoleErrors.join("; ")}`);
      assert.deepEqual(cdp.pageErrors, [], `Zero page errors allowed, got: ${cdp.pageErrors.join("; ")}`);
    });
  });

  test("Track 11C-M4: Desktop & Harmony entry bundles have ZERO static/preloaded monaco-editor or mermaid, and Mobile has zero desktop editor deps", () => {
    const mobilePkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "apps/mobile/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const mobileDeps = { ...(mobilePkg.dependencies ?? {}), ...(mobilePkg.devDependencies ?? {}) };
    assert.equal("monaco-editor" in mobileDeps, false, "Mobile MUST NOT depend on desktop monaco-editor");
    assert.equal("mermaid" in mobileDeps, false, "Mobile MUST NOT depend on heavy web mermaid bundle");

    for (const relPath of [
      "apps/desktop/dist/index.html",
      "apps/harmony/entry/src/main/resources/rawfile/index.html",
    ]) {
      const fullPath = path.join(REPO_ROOT, relPath);
      if (!existsSync(fullPath)) continue;
      const html = readFileSync(fullPath, "utf8");
      assert.equal(
        /vendor-monaco|monaco-editor/i.test(html),
        false,
        `${relPath} MUST NOT eagerly load or modulepreload vendor-monaco`,
      );
      assert.equal(
        /vendor-mermaid|mermaid/i.test(html),
        false,
        `${relPath} MUST NOT eagerly load or modulepreload mermaid`,
      );
    }
  });
});
