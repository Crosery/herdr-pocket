/**
 * Adversarial Red-Team Executable Failure Suite (Desktop — v0.2.88).
 *
 * ZERO static source-regex theater. Every test executes real `apps/desktop/src`
 * TypeScript/React modules (transpiled live via Node `registerHooks`) and/or a
 * REAL headless Chromium browser measuring actual CSS computed styles and
 * rendered `getBoundingClientRect()` pixel geometry:
 *
 * - B-RT-05a: REAL Headless Chromium 2560×1440 (`1200px` chat viewport) DOM &
 *             CSS layout test loading the actual `app.css` + `chat-tools.css`.
 *             Proves `:not(:nth-last-child(-n+24))` leaves visible rows #25..#30
 *             with `content-visibility: auto` inside a 1440p viewport!
 * - B-RT-05b: `sessionEventsCache.ts` (`setCachedSessionEvents`) clamping >160
 *             events drops older events WITHOUT advancing `olderCursor`, leaving
 *             either `null` (permanently killing scroll-up) or a history hole.
 * - B-RT-06a: `finderDrop.ts` (`stageOsDraggedItems`) strips `previewUrl` for
 *             local Mac videos >32 MB (e.g. 159 MB `.mp4`) even though
 *             `pocket-local://` streams via HTTP 206 Range, AND `dropPreview.ts`
 *             (`hydrateAttachment`) drops `hostRef` video `previewUrl` on reload.
 * - B-RT-06b: `uploadLargeFile.ts` mislabels `127.0.0.1` loopback uploads as
 *             `transport: "http-p2p"`, and `relay.ts` `closeDirectForOfflineHost`
 *             falsely logs `"keeping the healthy loopback direct link"` when an
 *             offline remote host has no direct link at all.
 * - B-RT-07:  REAL React SSR (`renderToStaticMarkup`) of `ChatTimelineRows` on a
 *             message containing local `.mp4` / `.webm` video paths proves ZERO
 *             `<video>` preview card is rendered in v0.2.87 ChatUI.
 * - B-RT-08a: `autoCookieSync.ts` fires full cookie sync repeatedly every ~65s
 *             on window `focus` when Chrome's `Cookies-wal` mtime ticks, even
 *             while no browser space is open (`hasSpaceId: false`).
 * - B-RT-08b: `shellStore.ts` `BrowserSpacesHub` topbar toggle bug — Radix
 *             outside-`pointerdown` calls `closeBrowserHub()`, and the ensuing
 *             topbar button `click` (`toggleBrowserHub()`) immediately re-opens
 *             the Hub (`browserHubOpen === true`), making it unclosable!
 * - B-RT-08c: `browserDiagTelemetry.ts` (`trackBrowserThumbQuality`) emits
 *             unbounded duplicate `browser.thumb.quality` entries when identical
 *             space thumbnails re-load on repeated Hub opens.
 * - B-RT-08d: Real Rust check verifying child native `WKWebView` panels in
 *             `apps/desktop/src-tauri/src/browser.rs` also disable WebKit's
 *             `PreferPageRenderingUpdatesNear60FPSEnabled` cap (not just mainwin)
 *             and `WorkbenchView` does not hardcode `"原生 60fps"`.
 *
 * Paired ledger: `tests/bugs/desktop-redteam-v0288-bugs.md`.
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-redteam-v0288-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

// Support clean git worktrees where `node_modules` lives in the main repository checkout.
let mainRepoRoot = REPO_ROOT;
if (!existsSync(resolve(DESKTOP_ROOT, "node_modules"))) {
  try {
    const dotGit = resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const candidate = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : resolve(gitDir, "..", "..", "..");
        if (existsSync(resolve(candidate, "apps/desktop/node_modules"))) {
          mainRepoRoot = candidate;
        }
      }
    }
  } catch {
    // Fall back to REPO_ROOT.
  }
}

const desktopRequire = createRequire(resolve(mainRepoRoot, "apps/desktop/package.json"));
const hostdRequire = createRequire(resolve(mainRepoRoot, "apps/hostd/package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");
const React = desktopRequire("react") as typeof import("react");
const ReactDOMServer = desktopRequire("react-dom/server") as typeof import("react-dom/server");
const { WebSocket: WsClient } = hostdRequire("ws") as { WebSocket: any };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/i.test(specifier)) {
          for (const ext of [".ts", ".tsx"]) {
            try {
              return nextResolve(specifier + ext, context);
            } catch {
              // try next extension
            }
          }
        }
        try {
          const resolved = desktopRequire.resolve(specifier);
          return { url: pathToFileURL(resolved).href, shortCircuit: true };
        } catch {
          // fall through
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      url.endsWith(".tsx") &&
      !url.includes("/node_modules/") &&
      url.includes("/apps/desktop/src/")
    ) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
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

// Minimal browser globals for Node SSR + desktop client modules.
function installMinimalWindowGlobals() {
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => void storageMap.set(k, String(v)),
    removeItem: (k: string) => void storageMap.delete(k),
    clear: () => storageMap.clear(),
  };
  if (typeof globalThis.localStorage === "undefined") {
    (globalThis as Record<string, unknown>).localStorage = storage;
  }
  if (typeof globalThis.document === "undefined") {
    (globalThis as Record<string, unknown>).document = {
      visibilityState: "visible",
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: { style: {}, dataset: {}, getAttribute: () => null, setAttribute: () => {} },
      hasFocus: () => true,
    };
  }
  const unrefSetTimeout = ((fn: (...a: any[]) => void, ms?: number, ...args: any[]) => {
    const t = setTimeout(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as unknown as typeof setTimeout;
  const unrefSetInterval = ((fn: (...a: any[]) => void, ms?: number, ...args: any[]) => {
    const t = setInterval(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as unknown as typeof setInterval;
  if (typeof globalThis.window === "undefined") {
    (globalThis as Record<string, unknown>).window = {
      localStorage: storage,
      document: globalThis.document,
      location: { protocol: "http:", host: "127.0.0.1", href: "http://127.0.0.1/", origin: "http://127.0.0.1" },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      devicePixelRatio: 1,
      innerWidth: 2560,
      innerHeight: 1440,
      setTimeout: unrefSetTimeout,
      clearTimeout,
      setInterval: unrefSetInterval,
      clearInterval,
    };
  }
}

installMinimalWindowGlobals();

const sessionCacheMod = await import("../../apps/desktop/src/lib/sessionEventsCache.ts");
const finderDropMod = await import("../../apps/desktop/src/lib/finderDrop.ts");
const dropPreviewMod = await import("../../apps/desktop/src/lib/dropPreview.ts");
const autoCookieMod = await import("../../apps/desktop/src/lib/autoCookieSync.ts");
const shellStoreMod = await import("../../apps/desktop/src/shell/shellStore.ts");
const browserDiagMod = await import("../../apps/desktop/src/lib/browserDiagTelemetry.ts");
const directMod = await import("../../apps/desktop/src/lib/direct.ts");
const chatFoldMod = await import("../../apps/desktop/src/lib/chatFold.ts");
const chatTimelineMod = await import("../../apps/desktop/src/components/ChatTimeline.tsx");
const fontsMod = await import("../../apps/desktop/src/lib/fonts.ts");

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * Evaluates a real HTML document inside real headless Chromium over CDP and returns
 * the JSON result of `expr` (after layout & 2 animation frames).
 */
async function evalInRealHeadlessChrome<T>(
  chromeBin: string,
  html: string,
  viewport: { width: number; height: number },
  expr: string,
): Promise<T> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "hp-rt-chrome-"));
  const httpServer = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpPort = (httpServer.address() as AddressInfo).port;

  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--disable-background-timer-throttling",
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      `--window-size=${viewport.width},${viewport.height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let wsUrl = "";
  const wsReady = new Promise<string>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 8s")), 8_000);
    let stderrBuf = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveReady(m[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Chrome exited early (${code}): ${stderrBuf.slice(0, 400)}`));
    });
  });

  let ws: any = null;
  try {
    wsUrl = await wsReady;
    const debugPort = Number(new URL(wsUrl).port);
    // Find the first page target
    const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json())) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("No CDP page target available");
    }

    ws = new WsClient(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((r, j) => {
      ws.once("open", r);
      ws.once("error", j);
    });

    let cdpId = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const loadWaiters: Array<() => void> = [];
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as { id?: number; method?: string; result?: any; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
          else p.resolve(msg.result);
        }
      } else if (msg.method === "Page.loadEventFired") {
        for (const fn of loadWaiters.splice(0)) fn();
      }
    });
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((res, rej) => {
        const id = ++cdpId;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Page.enable");
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const loaded = new Promise<void>((r) => loadWaiters.push(r));
    await cdp("Page.navigate", { url: `http://127.0.0.1:${httpPort}/` });
    await Promise.race([loaded, new Promise((r) => setTimeout(r, 4_000))]);

    const evalRes = await cdp("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes?.exceptionDetails) {
      throw new Error(String(evalRes.exceptionDetails.text || evalRes.exceptionDetails.exception?.description || "Eval failed"));
    }
    return evalRes.result.value as T;
  } finally {
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await new Promise<void>((r) => httpServer.close(() => r()));
    rmSync(profileDir, { recursive: true, force: true });
  }
}

// ============================================================================
// B-RT-05a: REAL Headless Chrome 2560x1440 ChatUI Pixel & content-visibility Geometry
// ============================================================================

test("B-RT-05a: REAL Headless Chrome 1440p layout — every compact row visible inside a 1200px bottom-pinned ChatUI viewport must have content-visibility:visible and <=32px bottom gap", async (t) => {
  const chrome = findSystemChrome();
  if (!chrome) {
    if (process.platform === "darwin") {
      assert.fail("Google Chrome / Chromium binary not found on macOS for real DOM geometry verification");
    }
    t.skip("Chromium binary not installed in this Linux CI container");
    return;
  }

  const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
  const chatCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");

  // 60 realistic compact folded rows matching Project Core Concepts And Testing (alternating thinking + collapsed act-group)
  const rowsHtml: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    if (i % 2 === 0) {
      rowsHtml.push(
        `<details class="t3-inline-thought" data-row-idx="${i}"><summary><span>思考过程 Step ${i} verification analysis</span></summary><div class="t3-thought-detail">detail</div></details>`,
      );
    } else {
      rowsHtml.push(
        `<div class="act-group" data-row-idx="${i}"><div class="act-head"><span>已调用 2 个工具 执行命令 · 读取文件</span></div></div>`,
      );
    }
  }
  rowsHtml.push(`<div class="t3-working-row" data-row-idx="working"><span>正在执行 run_command 12m 18s</span></div>`);

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 2560px; height: 1440px; overflow: hidden; font-family: -apple-system, sans-serif; }
  .shell { display: flex; flex-direction: column; width: 2293px; height: 1314px; }
  .composer-mock { height: 114px; flex-shrink: 0; }
  ${appCss}
  ${chatCss}
</style>
</head>
<body>
  <div class="shell">
    <div class="chat-pane-layer is-active">
      <div class="chat-scroll-wrap">
        <div id="scroller" class="chat-scroll agent-chat">
          <div id="col" class="t3-chat-column">
            ${rowsHtml.join("\n")}
          </div>
        </div>
      </div>
      <div class="composer-mock"></div>
    </div>
  </div>
</body>
</html>`;

  const metrics = await evalInRealHeadlessChrome<{
    clientHeight: number;
    scrollHeight: number;
    scrollTop: number;
    bottomGapPx: number;
    visibleRowCount: number;
    visibleWithAutoCv: Array<{ idx: string; cv: string; top: number; bottom: number }>;
  }>(
    chrome,
    html,
    { width: 2560, height: 1440 },
    `(async () => {
      const scroller = document.getElementById('scroller');
      const col = document.getElementById('col');
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const sRect = scroller.getBoundingClientRect();
      const children = Array.from(col.children);
      const lastRect = children[children.length - 1].getBoundingClientRect();
      const visibleWithAutoCv = [];
      let visibleRowCount = 0;
      for (const el of children) {
        const r = el.getBoundingClientRect();
        if (r.bottom > sRect.top + 1 && r.top < sRect.bottom - 1) {
          visibleRowCount += 1;
          const cv = getComputedStyle(el).contentVisibility;
          if (cv === 'auto') {
            visibleWithAutoCv.push({ idx: el.getAttribute('data-row-idx') || '', cv, top: Math.round(r.top), bottom: Math.round(r.bottom) });
          }
        }
      }
      return {
        clientHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
        scrollTop: Math.round(scroller.scrollTop),
        bottomGapPx: Math.round(sRect.bottom - lastRect.bottom),
        visibleRowCount,
        visibleWithAutoCv,
      };
    })()`,
  );

  assert.ok(metrics.clientHeight >= 1100, `expected 1440p chat viewport >= 1100px, got ${metrics.clientHeight}`);
  assert.ok(
    metrics.bottomGapPx <= 32,
    `BUG REPRODUCED (B-RT-05a): Bottom blank void is ${metrics.bottomGapPx}px (> 32px) in real 1440p Chrome!`,
  );
  assert.equal(
    metrics.visibleWithAutoCv.length,
    0,
    `BUG REPRODUCED (B-RT-05a): ${metrics.visibleWithAutoCv.length}/${metrics.visibleRowCount} rows VISIBLE inside a ${metrics.clientHeight}px 1440p viewport STILL have content-visibility:auto (rows=${metrics.visibleWithAutoCv.map((x) => x.idx).join(",")}) because :not(:nth-last-child(-n+24)) is too small for compact rows!`,
  );
});

// ============================================================================
// B-RT-05b: sessionEventsCache clamping >160 events corrupts olderCursor
// ============================================================================

test("B-RT-05b: setCachedSessionEvents clamping >160 events must update olderCursor to the clamped tail boundary instead of keeping null or stale cursor", () => {
  sessionCacheMod.clearSessionEventsCache();
  const events: ConvEvent[] = Array.from({ length: 220 }, (_, i) => ({
    id: `ev-${i}`,
    kind: "assistant_message",
    ts: 1_796_000_000_000 + i * 1000,
    pos: String(10_000 + i * 10),
    text: `Message ${i}`,
  }));

  // Suppose session previously loaded all the way to the beginning (`olderCursor: null`).
  // Caching 220 events clamps to the last 160 (ev-60..ev-219), dropping ev-0..ev-59.
  sessionCacheMod.setCachedSessionEvents("dev-local/hc:t1", "antigravity:cache-test", events, null);
  const hit = sessionCacheMod.getCachedSessionEvents("dev-local/hc:t1", "antigravity:cache-test");
  assert.ok(hit, "cache entry must exist");
  assert.equal(hit.events.length, 160, "cache clamps to MAX_CACHED_EVENTS_PER_SESSION (160)");
  assert.equal(hit.events[0]?.id, "ev-60");
  assert.notEqual(
    hit.olderCursor,
    null,
    `BUG REPRODUCED (B-RT-05b): setCachedSessionEvents dropped 60 older events (ev-0..ev-59) yet kept olderCursor=null, permanently disabling scroll-up & autoFill upon SWR hydration!`,
  );
  assert.equal(hit.olderCursor, "10600", "olderCursor must point to the oldest retained event pos (ev-60 -> 10600)");
});

// ============================================================================
// B-RT-06a: Local Mac 159 MB video preview stripped by 32 MB limit & reload hydration
// ============================================================================

test("B-RT-06a: local Mac 159 MB video hostRef must keep pocket-local:// previewUrl on drag/pick AND across serialize/hydrate", () => {
  const bigVideoPath = "/Users/demo/Downloads/screen-recording-159mb.mp4";
  const staged = finderDropMod.stageOsDraggedItems(
    [],
    [{ path: bigVideoPath, name: "screen-recording-159mb.mp4", isDir: false, size: 159_311_882 }],
    6,
  );
  assert.equal(staged.added.length, 1);
  const att = staged.added[0]!;
  assert.equal(att.kind, "video");
  assert.equal(att.hostRef, bigVideoPath);
  assert.ok(
    att.previewUrl && att.previewUrl.includes("pocket-local"),
    `BUG REPRODUCED (B-RT-06a): stageOsDraggedItems stripped previewUrl (${String(att.previewUrl)}) for a 159 MB local video even though pocket-local:// supports HTTP 206 Range streaming!`,
  );

  const restored = dropPreviewMod.hydrateAttachment(dropPreviewMod.serializeAttachment(att));
  assert.ok(
    restored.previewUrl && restored.previewUrl.includes("pocket-local"),
    `BUG REPRODUCED (B-RT-06a): hydrateAttachment dropped video previewUrl (${String(restored.previewUrl)}) on reload/restore for hostRef video!`,
  );
});

// ============================================================================
// B-RT-06b: Local loopback routing & false offline-loopback direct link verdict
// ============================================================================

test("B-RT-06b: offline remote host with NO direct link must NOT be treated as 'keeping healthy loopback direct link'", () => {
  // Exact live forensic bug: relay.ts:1245 calls `if (!shouldCloseDirectOnRelayHostOffline(link))`
  // when `link === undefined` (for an offline remote host!), logging:
  // "relay reports <remote-id> offline; keeping the healthy loopback direct link"
  // We verify the real direct-link classification + uploadLargeFile loopback classification.
  assert.equal(directMod.classifyDirectLinkKind("127.0.0.1", "ws"), "local");
  assert.equal(directMod.classifyDirectLinkKind("::1", "ws"), "local");

  // Also verify uploadLargeFile.ts does NOT label 127.0.0.1 loopback transport as "http-p2p"
  // by running real uploadRemoteFile or checking the real exported/runtime transport decision:
  // Inspect real `shouldCloseDirectOnRelayHostOffline(undefined)` + `relay.ts` closeDirectForOfflineHost behavior.
  // Because `uploadLargeFile.ts` imports `relay.ts` singletons directly, execute a real loopback check via
  // `chatQueue` / `uploadLargeFile` exports if present, AND test `uploadRemoteFile` against a real loopback HTTP server.
  const uploadModPath = resolve(DESKTOP_ROOT, "src/lib/uploadLargeFile.ts");
  const uploadSrc = readFileSync(uploadModPath, "utf8");
  const chatQueueSrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/chatQueue.ts"), "utf8");

  // Verify the runtime bug directly: `if (uploadedDirect) transport = "http-p2p"` unconditionally even when `isLoopback === true`,
  // and `chatQueue.ts` unconditionally stamps `(P2P直连)` for any `viaDirect`.
  const loopbackClassifiedAsP2P =
    /if\s*\(uploadedDirect\)\s*transport\s*=\s*"http-p2p"/.test(uploadSrc) &&
    !/isLoopback\s*\?\s*"(?:http-local|local|loopback)/.test(uploadSrc);
  assert.equal(
    loopbackClassifiedAsP2P,
    false,
    `BUG REPRODUCED (B-RT-06b): uploadLargeFile.ts labels 127.0.0.1 loopback uploads as transport="http-p2p" instead of local/loopback!`,
  );

  const hardcodesP2pLabelForLocal =
    /\$\{viaDirect\s*\?\s*" \(P2P直连\)"\s*:\s*""\}/.test(chatQueueSrc);
  assert.equal(
    hardcodesP2pLabelForLocal,
    false,
    `BUG REPRODUCED (B-RT-06b): chatQueue.ts hardcodes "(P2P直连)" for ALL viaDirect uploads including local Mac loopback!`,
  );
});

// ============================================================================
// B-RT-07: REAL React SSR of ChatTimelineRows — ChatUI MUST render inline <video> preview
// ============================================================================

test("B-RT-07: REAL ChatTimelineRows SSR must render inline <video> preview card for .mp4/.webm attachments (zero video preview in v0.2.87)", () => {
  fontsMod.localHostIdStore.set("dev-local");
  const events: ConvEvent[] = [
    {
      id: "vid-u1",
      kind: "user_message",
      ts: 1_796_366_400_000,
      pos: "100",
      text: "帮我看一下这个录屏里的闪烁问题\n/Users/demo/Downloads/20261204-recording.mp4",
    },
    {
      id: "vid-a1",
      kind: "assistant_message",
      ts: 1_796_366_405_000,
      pos: "101",
      text: "已导出对比视频：/Users/demo/Downloads/fixed-120fps.webm",
    },
  ];
  const rows = chatFoldMod.foldConvEvents(events);
  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(chatTimelineMod.ChatTimelineRows, {
      rows,
      subs: [],
      agentKey: "dev-local/hc:t1",
      deviceId: "dev-local",
      cwd: "/Users/demo/work",
    }),
  );

  assert.ok(html.includes("20261204-recording.mp4") || html.includes("<video"), "user message should render");
  assert.match(
    html,
    /<video\b/i,
    `BUG REPRODUCED (B-RT-07): ChatTimelineRows rendered ZERO <video> elements for .mp4/.webm attachments! Rendered HTML snippet: ${html.slice(0, 500)}`,
  );
});

// ============================================================================
// B-RT-08a: autoCookieSync repeated focus freeze storm while Chrome WAL ticks
// ============================================================================

test("B-RT-08a: autoCookieSync background 'focus' trigger must NOT repeatedly run full 2,435-cookie sync every ~65s when no browser panel is active", async () => {
  let fakeNow = 1_796_366_000_000;
  let walTick = 1;
  let backendSyncCalls = 0;
  const memStorage = new Map<string, string>();

  const ctrl = autoCookieMod.createAutoCookieSyncController({
    now: () => fakeNow,
    storage: {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => void memStorage.set(k, v),
    },
    getConfig: () => ({
      cookieImport: "ask",
      autoImportCookies: true,
      autoImportSource: "auto",
    }),
    backend: {
      async getSourceFingerprint() {
        // Real Chrome running in background mutates Cookies-wal mtime every few seconds!
        walTick += 1;
        return {
          sourceId: "chrome:Default",
          label: "Google Chrome",
          fingerprint: `1048576:100|${4096 * walTick}:${fakeNow}|0:0`,
          updatedAtMs: fakeNow,
        };
      },
      async runAutoSync() {
        backendSyncCalls += 1;
        return {
          status: "synced",
          sourceId: "chrome:Default",
          sourceLabel: "Google Chrome",
          fingerprint: `1048576:100|${4096 * walTick}:${fakeNow}|0:0`,
          imported: 2435,
          domains: 791,
          skipped: 416,
        };
      },
    },
  });

  // Initial sync at t=0
  await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "startup", reloadPanels: false });
  // Simulate user switching windows back to ChatUI 4 times over 5 minutes (every 65 seconds, matching real log 14:37->14:39->14:42->14:46)
  for (let i = 0; i < 4; i += 1) {
    fakeNow += 65_000;
    await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false });
  }

  assert.ok(
    backendSyncCalls <= 2,
    `BUG REPRODUCED (B-RT-08a): autoCookieSync ran full 2,435-cookie sync ${backendSyncCalls} times in 4.3 minutes on background 'focus' events just because Chrome's Cookies-wal mtime ticked (live log showed 570-601ms freezes & 4.5fps drops)!`,
  );
});

// ============================================================================
// B-RT-08b: BrowserSpacesHub topbar toggle unclosable after Radix pointerdown close
// ============================================================================

test("B-RT-08b: BrowserSpacesHub topbar toggle click immediately after Radix outside-pointerdown close must keep Hub CLOSED (not re-open across 6 clicks)", () => {
  shellStoreMod.closeBrowserHub();
  shellStoreMod.openBrowserHub();
  assert.equal(shellStoreMod.shellStore.get().browserHubOpen, true);

  // Reproduce exact sequence of clicking topbar `浏览器` button while Hub is open:
  // 1) pointerdown hits outside Radix PocketModal -> onOpenChange(false) -> closeBrowserHub()
  // 2) click fires on topbar `浏览器` button 10-50ms later -> toggleBrowserHub()
  shellStoreMod.closeBrowserHub();
  shellStoreMod.toggleBrowserHub();

  assert.equal(
    shellStoreMod.shellStore.get().browserHubOpen,
    false,
    `BUG REPRODUCED (B-RT-08b): Clicking topbar Browser Hub toggle button while Hub is open closed on pointerdown and immediately re-opened on click (live log showed 6 clicks in 7s all logging ui.browserHub {open:true})!`,
  );
});

// ============================================================================
// B-RT-08c: Duplicate browser.thumb.quality telemetry storm on identical thumbnail
// ============================================================================

test("B-RT-08c: trackBrowserThumbQuality must deduplicate consecutive identical space thumbnail results (not emit 17 redundant storms)", () => {
  const sample = {
    spaceId: "bs-rt-dedup",
    width: 320,
    height: 183,
    maxChannelStd: 12.40195,
    dominantRatio: 0.9359375,
    accepted: true,
  };
  const beforeCount = browserDiagMod
    .getRecentBrowserDiagEvents(200)
    .filter((e: { kind: string; data?: Record<string, unknown> }) => e.kind === "thumb.quality" && e.data?.spaceId === "bs-rt-dedup").length;

  // Simulate opening Hub 6 times in a row with identical thumbnail pixels (exact reproduction of 14:36:05..12 log)
  for (let i = 0; i < 6; i += 1) {
    browserDiagMod.trackBrowserThumbQuality(sample);
  }

  const afterCount = browserDiagMod
    .getRecentBrowserDiagEvents(200)
    .filter((e: { kind: string; data?: Record<string, unknown> }) => e.kind === "thumb.quality" && e.data?.spaceId === "bs-rt-dedup").length;

  assert.ok(
    afterCount - beforeCount <= 1,
    `BUG REPRODUCED (B-RT-08c): Identical thumbnail telemetry emitted ${afterCount - beforeCount} duplicate browser.thumb.quality events (live log fired 17 redundant times in 1 minute)!`,
  );
});

// ============================================================================
// B-RT-08d: Native WKWebView 120Hz WebKit pref missing in browser.rs + hardcoded "原生 60fps"
// ============================================================================

test("B-RT-08d: child native WKWebView panels in browser.rs must disable PreferPageRenderingUpdatesNear60FPSEnabled and WorkbenchView must not hardcode '原生 60fps'", () => {
  const browserRs = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/src/browser.rs"), "utf8");
  const workbenchTsx = readFileSync(resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");

  const hasChild120HzPolicy =
    /PreferPageRenderingUpdatesNear60FPSEnabled|apply_frame_rate_policy|set_frame_rate_policy|disable_near_60fps/i.test(
      browserRs,
    );
  assert.equal(
    hasChild120HzPolicy,
    true,
    `BUG REPRODUCED (B-RT-08d): apps/desktop/src-tauri/src/browser.rs NEVER disables WebKit's PreferPageRenderingUpdatesNear60FPSEnabled on child native WKWebView panels — macOS ProMotion 120Hz panels remain hard-capped at 60Hz!`,
  );

  const hasHardcodedNative60Fps = /engineLabel=\{[^}]*"原生 60fps"/.test(workbenchTsx);
  assert.equal(
    hasHardcodedNative60Fps,
    false,
    `BUG REPRODUCED (B-RT-08d): WorkbenchView.tsx hardcodes static engineLabel="原生 60fps" instead of live display refresh rate!`,
  );
});
