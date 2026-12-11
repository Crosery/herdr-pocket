/**
 * Permanent real-browser + CSS & placement guardrail regression suite for v0.3.17:
 * - B-317-UI-01: `.composer-queue-shelf` must never be truncated to 44px in full-height side-by-side splits
 *   or bisect a queued item & its steer/interrupt buttons at any pane height; `.composer-queue-head` &
 *   `.composer-queue-item` must hold `flex: 0 0 auto`.
 * - B-317-UI-02: `.ask-deck` and `.composer-input-wrap textarea` must keep full spacious geometry in
 *   full-height left/right splits (never `.is-split` over-crushing) while ultra-short vertical splits
 *   (`paneH = 198px`) still keep `.composer-model-btn`/`.composer-effort-btn` strictly inside pane bounds.
 * - B-317-UI-03: `.t3-composer-shell` must stay `overflow: visible` at all heights so upward popovers
 *   (`.slash-pop`, `.usage-card`, `.rt-pin-drawer`, `.v3-spatial-hint`) are never clipped, AND
 *   `resizeComposerTextarea` must read computed `maxHeight` (e.g. `84px`), clamp height, and enable `overflowY = "auto"`.
 * - B-317-UI-04/05/06: `computeUsagePortalPlacement`, `computeSlashPortalPlacement`, and
 *   `computePinDrawerMaxHeightPx` clamp cleanly inside `1024×680` / 2-row / 4-pane viewports (`top >= 12px`, zero negative `y`).
 * - B-317-UI-07: Static dark-mode contrast guardrail across ALL `apps/desktop/src/styles/*.css` files ensuring
 *   ZERO rules combine `background(-color): var(--primary)` with hardcoded `#fff` / `#ffffff` / `white`.
 * - B-317-UI-MOBILE: `MobileAgentDetail.tsx` guards info branch with `seg === "info"`, `App.tsx` wires
 *   `dispatchPaneFind` & skips GitHub auto-update on HarmonyOS, `layout.ts` `tierFor()` grants desktop tier
 *   on wide HarmonyOS (`>= 860px`), and `PocketUI.tsx` does not apply single-line `truncate` on `pk-dialog-subtitle`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DESKTOP_ROOT = path.join(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.join(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.join(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.join(REPO_ROOT, "packages/update/src/index.ts")).href;
const STYLES_DIR = path.join(DESKTOP_ROOT, "src/styles");

const requireFromHostd = createRequire(path.join(REPO_ROOT, "apps/hostd/package.json"));
const requireFromDesktop = createRequire(DESKTOP_PKG_PATH);
const WsClient = requireFromHostd("ws");
const ts = requireFromDesktop("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-v317ui-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v317ui-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v317ui-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v317ui-stub:asset", shortCircuit: true };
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

    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if (
        (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        parentIsRepo &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("herdr-v317ui-stub:")
      ) {
        try {
          return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
        } catch {
          // fall through
        }
        try {
          const resolved = requireFromDesktop.resolve(specifier);
          return { url: pathToFileURL(resolved).href, shortCircuit: true };
        } catch {
          // fall through
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-v317ui-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v317ui-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v317ui-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v317ui-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const [cleanUrl, queryPart] = url.split("?");
      const baseClean = cleanUrl!.split("#")[0]!;
      if (baseClean.endsWith(".tsx") || baseClean.endsWith(".ts")) {
        const fsPath = path.resolve(fileURLToPath(baseClean));
        if (fsPath !== THIS_FILE) {
          let src = readFileSync(fsPath, "utf8");
          if (queryPart === "v0317-expose=usage") {
            src += "\nexport { computeUsagePortalPlacement };\n";
          } else if (queryPart === "v0317-expose=slash") {
            src += "\nexport { computeSlashPortalPlacement };\n";
          } else if (queryPart === "v0317-expose=pin") {
            src += "\nexport { computePinDrawerMaxHeightPx };\n";
          }
          const out = ts.transpileModule(src, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }
    return nextLoad(url, context);
  },
});

const [composerKeysMod, layoutMod, usageCardMod, slashPopupMod, pinBarMod] = await Promise.all([
  import(pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/composerKeys.ts")).href),
  import(pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/layout.ts")).href),
  import(`${pathToFileURL(path.join(DESKTOP_ROOT, "src/components/AgentUsageCard.tsx")).href}?v0317-expose=usage`),
  import(`${pathToFileURL(path.join(DESKTOP_ROOT, "src/components/SlashCommandPopup.tsx")).href}?v0317-expose=slash`),
  import(`${pathToFileURL(path.join(DESKTOP_ROOT, "src/components/ChatRuntimePinBar.tsx")).href}?v0317-expose=pin`),
]);

const { resizeComposerTextarea } = composerKeysMod;
const { tierFor } = layoutMod;
const { computeUsagePortalPlacement } = usageCardMod as {
  computeUsagePortalPlacement: (anchor: HTMLElement | null | undefined) => {
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
  } | null;
};
const { computeSlashPortalPlacement } = slashPopupMod as {
  computeSlashPortalPlacement: (anchor: HTMLElement | null | undefined) => {
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
  } | null;
};
const { computePinDrawerMaxHeightPx } = pinBarMod as {
  computePinDrawerMaxHeightPx: (wrapEl: HTMLElement | null) => number | null;
};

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

async function runInHeadlessChrome<T>(
  chromeBin: string,
  html: string,
  viewport: { width: number; height: number },
  fn: (cdp: (method: string, params?: Record<string, unknown>) => Promise<any>) => Promise<T>,
): Promise<T> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "hp-v0317-chrome-"));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const httpPort = (server.address() as AddressInfo).port;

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

  const wsUrl = await new Promise<string>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 10s")), 10_000);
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
    const debugPort = Number(new URL(wsUrl).port);
    const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json())) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No CDP page target available");
    ws = new WsClient(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((r, j) => {
      ws.once("open", r);
      ws.once("error", j);
    });
    let cdpId = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const loadWaiters: Array<() => void> = [];
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id?: number;
        method?: string;
        result?: any;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
          else p.resolve(msg.result);
        }
      } else if (msg.method === "Page.loadEventFired") {
        for (const w of loadWaiters.splice(0)) w();
      }
    });
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = ++cdpId;
        pending.set(id, { resolve, reject });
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
    await loaded;
    await cdp("Runtime.evaluate", {
      expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
      awaitPromise: true,
    });
    return await fn(cdp);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
        const t = setTimeout(resolve, 1_000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    } catch {
      // ignore
    }
    server.close();
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient OS lock
    }
  }
}

describe("v0.3.17 composer truncation, split-pane container queries & popover clipping guardrails", () => {
  test("B-317-UI-01/02/03 (static CSS): height-gated @container pane-body replaces .is-split crushing and preserves overflow: visible", () => {
    const shellCss = readFileSync(path.join(STYLES_DIR, "shell.css"), "utf8");
    const chatToolsCss = readFileSync(path.join(STYLES_DIR, "chat-tools.css"), "utf8");

    // 1. `.v3-pane-body` declares size container query context without dropping `contain: layout paint style`.
    assert.match(
      shellCss,
      /\.v3-pane-body\s*\{[^}]*contain:\s*layout\s+paint\s+style;[^}]*container-type:\s*size;[^}]*container-name:\s*pane-body;/s,
      ".v3-pane-body must declare container-type: size and container-name: pane-body",
    );

    // 2. `.v3-pane.is-split` must NEVER override `.composer-queue-shelf`, `.ask-deck`, or composer textarea height!
    assert.doesNotMatch(
      shellCss,
      /\.v3-pane\.is-split\s+\.v3-pane-body\s+\.(?:composer-queue-shelf|t3-composer-shell|composer-card|composer-input-wrap|composer-foot)/,
      ".v3-pane.is-split must never crush full-height side-by-side split composers",
    );

    // 3. `.t3-composer-shell` must NEVER use `overflow-y: auto` (which clips upward popovers & spatial hints).
    assert.match(
      shellCss,
      /\.v3-pane-body\s+\.t3-composer-shell\s*\{[^}]*overflow:\s*visible;/s,
      ".v3-pane-body .t3-composer-shell must keep overflow: visible",
    );
    assert.doesNotMatch(
      shellCss,
      /\.t3-composer-shell(?::[a-z-]+(?:\([^)]*\))?)*\s*\{[^}]*overflow(?:-y)?:\s*(?:auto|hidden|scroll)/s,
      ".t3-composer-shell itself must not clip upward popovers with overflow-y: auto/hidden/scroll",
    );

    // 4. Compact adjustments are strictly scoped behind `@container pane-body (max-height: ...)`.
    assert.match(shellCss, /@container\s+pane-body\s*\(\s*max-height:\s*300px\s*\)/);
    assert.match(shellCss, /@container\s+pane-body\s*\(\s*max-height:\s*215px\s*\)/);

    // 5. Queue shelf header & items and AskQuestionDeck children must never vertically flex-crush.
    assert.match(chatToolsCss, /\.composer-queue-head\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
    assert.match(chatToolsCss, /\.composer-queue-item\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
    assert.match(chatToolsCss, /\.ask-deck\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0;/s);
  });

  test("B-317-UI-01/02/03 (real Headless Chrome): zero truncation across full-height side-by-side split, short vertical split & 198px 3-way split", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }

    const appCss = readFileSync(path.join(STYLES_DIR, "app.css"), "utf8");
    const shellCss = readFileSync(path.join(STYLES_DIR, "shell.css"), "utf8");
    const chatToolsCss = readFileSync(path.join(STYLES_DIR, "chat-tools.css"), "utf8");
    const btwSlashCss = readFileSync(path.join(STYLES_DIR, "btw-slash.css"), "utf8");
    const runtimeDockCss = readFileSync(path.join(STYLES_DIR, "runtime-dock.css"), "utf8");

    const buildPaneHtml = (opts: {
      id: string;
      width: number;
      height: number;
      queueCount?: number;
      withAskDeck?: boolean;
      withPinBar?: boolean;
      withExpandedPinDrawer?: boolean;
      withSlashPop?: boolean;
      withUsageCard?: boolean;
      withSpatialHint?: boolean;
    }) => {
      const queueItems = Array.from({ length: opts.queueCount ?? 0 }, (_, i) => `
        <div class="composer-queue-item" data-idx="${i}">
          <span class="composer-queue-idx">${i + 1}</span>
          <span class="composer-queue-text">排查 v0.3.17 分屏排队消息与按钮不被腰斩的第 ${i + 1} 条测试消息</span>
          <span class="composer-queue-actions">
            <button type="button" class="composer-queue-act">插队</button>
            <button type="button" class="composer-queue-act">打断</button>
          </span>
        </div>`).join("");

      const queueHtml =
        (opts.queueCount ?? 0) > 0
          ? `<div class="composer-queue-shelf">
               <div class="composer-queue-head">
                 <span class="composer-queue-title">排队中 (${opts.queueCount})</span>
                 <span class="composer-queue-hint">当前轮次结束后自动发送</span>
               </div>
               ${queueItems}
             </div>`
          : "";

      const askHtml = opts.withAskDeck
        ? `<div class="ask-deck">
             <div class="ask-deck-head">
               <span class="ask-deck-badge-row"><span class="ask-deck-pill">需要确认</span><span class="ask-deck-counter">1/1</span></span>
             </div>
             <div class="ask-deck-question">确认本次正式版发布策略？</div>
             <div class="ask-deck-options is-stacked">
               <button type="button" class="ask-deck-opt"><span class="ask-deck-key">1</span><span>直接发正式版 v0.3.17 (Recommended)</span></button>
               <button type="button" class="ask-deck-opt"><span class="ask-deck-key">2</span><span>先跑全量真浏览器门禁再发版</span></button>
               <button type="button" class="ask-deck-opt"><span class="ask-deck-key">3</span><span>附加更多极端压测用例</span></button>
             </div>
             <div class="ask-deck-foot"><button type="button" class="ask-deck-foot-btn primary">确认</button></div>
           </div>`
        : "";

      const pinHtml = opts.withPinBar
        ? `<div class="rt-pin-wrap${opts.withExpandedPinDrawer ? " is-expanded" : ""}">
             ${
               opts.withExpandedPinDrawer
                 ? `<div class="rt-pin-drawer" style="height:120px;display:flex;opacity:1;pointer-events:auto;">
                      <div class="rt-pin-drawer-head"><span>任务清单 2/3</span></div>
                    </div>`
                 : ""
             }
             <div class="rt-pin-bar"><span class="rt-pin-label">任务 2/3 · 修复分屏截断</span></div>
           </div>`
        : "";

      const usageHtml = opts.withUsageCard
        ? `<div class="usage-card" style="height:110px;">Context Window 42%</div>`
        : "";

      const slashHtml = opts.withSlashPop
        ? `<div class="slash-pop" style="height:140px;"><div class="slash-pop-head"><span class="slash-pop-title">命令</span></div></div>`
        : "";

      const spatialHintHtml = opts.withSpatialHint
        ? `<span class="v3-spatial-hint pos-top-right is-visible" style="opacity:1;height:18px;">⌘L</span>`
        : "";

      return `
        <div id="${opts.id}" class="v3-pane is-split is-focused" style="width:${opts.width}px;height:${opts.height}px;flex:none;">
          <div class="v3-pane-head" style="height:32px;flex:none;"><span>Agent Pane</span></div>
          <div class="v3-pane-body">
            <div class="agent-detail" style="display:flex;flex-direction:column;height:100%;min-height:0;">
              <div class="chat-pane-layer is-active">
                <div class="chat-scroll-wrap"><div class="chat-scroll"><div style="height:240px;">Chat transcript</div></div></div>
                <div class="t3-composer-shell">
                  ${pinHtml}
                  ${usageHtml}
                  ${askHtml}
                  ${queueHtml}
                  <div class="composer-card has-hint" style="position:relative;">
                    ${spatialHintHtml}
                    ${slashHtml}
                    <div class="composer-input-wrap"><textarea placeholder="输入消息…"></textarea></div>
                    <div class="composer-foot">
                      <div class="composer-tools">
                        <button type="button" class="composer-tool-btn">+</button>
                        <button type="button" class="composer-model-btn">Claude Opus 4.6</button>
                        <button type="button" class="composer-model-btn composer-effort-btn">max</button>
                      </div>
                      <div class="composer-actions">
                        <button type="button" class="composer-send-btn">发送</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
    };

    const html = `<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <style>
            ${appCss}
            ${shellCss}
            ${chatToolsCss}
            ${btwSlashCss}
            ${runtimeDockCss}
            body { margin: 0; padding: 12px; display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; background: #fff; }
          </style>
        </head>
        <body>
          ${buildPaneHtml({ id: "side-by-side-queue1", width: 620, height: 860, queueCount: 1, withPinBar: true, withSpatialHint: true })}
          ${buildPaneHtml({ id: "side-by-side-queue4", width: 620, height: 860, queueCount: 4 })}
          ${buildPaneHtml({ id: "side-by-side-ask", width: 620, height: 860, withAskDeck: true })}
          ${buildPaneHtml({ id: "side-by-side-popovers", width: 620, height: 860, withPinBar: true, withExpandedPinDrawer: true, withSlashPop: true, withUsageCard: true })}
          ${buildPaneHtml({ id: "short-vertical-split", width: 580, height: 310, queueCount: 1, withPinBar: true })}
          ${buildPaneHtml({ id: "ultra-compact-198", width: 580, height: 198, queueCount: 1, withPinBar: true })}
        </body>
      </html>`;

    const metrics = await runInHeadlessChrome(chromeBin, html, { width: 1440, height: 2200 }, async (cdp) => {
      const res = await cdp("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const measure = (id) => {
            const pane = document.getElementById(id);
            const pr = pane.getBoundingClientRect();
            const body = pane.querySelector(".v3-pane-body");
            const shell = pane.querySelector(".t3-composer-shell");
            const shelf = pane.querySelector(".composer-queue-shelf");
            const items = Array.from(pane.querySelectorAll(".composer-queue-item")).map((el) => {
              const r = el.getBoundingClientRect();
              const acts = Array.from(el.querySelectorAll("button")).map((b) => {
                const br = b.getBoundingClientRect();
                return { top: br.top, bottom: br.bottom, height: br.height };
              });
              return { top: r.top, bottom: r.bottom, height: r.height, acts };
            });
            const ask = pane.querySelector(".ask-deck");
            const ta = pane.querySelector(".composer-input-wrap textarea");
            const modelBtns = Array.from(pane.querySelectorAll(".composer-model-btn")).map((b) => {
              const br = b.getBoundingClientRect();
              return { bottom: br.bottom, overflowPx: Math.round((br.bottom - pr.bottom) * 10) / 10, height: br.height };
            });
            const popovers = {};
            for (const [k, sel] of [
              ["slashPop", ".slash-pop"],
              ["usageCard", ".usage-card"],
              ["pinDrawer", ".rt-pin-drawer"],
              ["spatialHint", ".v3-spatial-hint"],
            ]) {
              const el = pane.querySelector(sel);
              if (el) {
                const r = el.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                popovers[k] = {
                  width: Math.round(r.width),
                  height: Math.round(r.height),
                  top: Math.round(r.top),
                  bottom: Math.round(r.bottom),
                  aboveShellTop: r.top < shell.getBoundingClientRect().top,
                  aboveCardTop: r.bottom <= pane.querySelector(".composer-card").getBoundingClientRect().top,
                  hitInsidePopover: Boolean(hit && (hit === el || el.contains(hit))),
                };
              }
            }
            return {
              paneH: Math.round(pr.height),
              bodyH: Math.round(body.getBoundingClientRect().height),
              shellOverflowY: getComputedStyle(shell).overflowY,
              shelf: shelf
                ? {
                    height: Math.round(shelf.getBoundingClientRect().height),
                    clientH: shelf.clientHeight,
                    scrollH: shelf.scrollHeight,
                    bottom: shelf.getBoundingClientRect().bottom,
                    top: shelf.getBoundingClientRect().top,
                  }
                : null,
              items,
              askH: ask ? Math.round(ask.getBoundingClientRect().height) : null,
              textareaH: Math.round(ta.getBoundingClientRect().height),
              modelBtns,
              popovers,
            };
          };
          return {
            sideBySideQueue1: measure("side-by-side-queue1"),
            sideBySideQueue4: measure("side-by-side-queue4"),
            sideBySideAsk: measure("side-by-side-ask"),
            sideBySidePopovers: measure("side-by-side-popovers"),
            shortVertical: measure("short-vertical-split"),
            ultraCompact198: measure("ultra-compact-198"),
          };
        })()`,
      });
      return res.result.value;
    });

    // 1. Full-height side-by-side split (height=860, .is-split): ZERO truncation!
    const s1 = metrics.sideBySideQueue1;
    assert.equal(s1.shellOverflowY, "visible", "t3-composer-shell must remain overflow-y: visible");
    assert.ok(s1.shelf.height >= 64, `1-item queue shelf in side-by-side split must be >= 64px, got ${s1.shelf.height}px`);
    assert.ok(
      s1.shelf.scrollH <= s1.shelf.clientH + 1,
      `1-item queue shelf must not truncate/scroll (${s1.shelf.scrollH} > ${s1.shelf.clientH})`,
    );
    assert.ok(
      s1.items[0].bottom <= s1.shelf.bottom + 1,
      `queued item must sit 100% inside shelf (item.bottom=${s1.items[0].bottom}, shelf.bottom=${s1.shelf.bottom})`,
    );
    assert.ok(s1.items[0].height >= 28, `queued item height must be >= 28px, got ${s1.items[0].height}px`);
    assert.ok(s1.textareaH >= 36, `side-by-side split textarea must keep full >= 36px height, got ${s1.textareaH}px`);
    assert.ok(
      s1.popovers.spatialHint.height >= 16 && s1.popovers.spatialHint.aboveCardTop,
      `spatial hint floating above composer must render unclipped above card (${JSON.stringify(s1.popovers.spatialHint)})`,
    );

    // 2. 4-item queue shelf in side-by-side split: full 150px height + every item uncrushed >= 28px!
    const s4 = metrics.sideBySideQueue4;
    assert.ok(s4.shelf.height >= 140, `4-item queue shelf in side-by-side split should expand up to ~150px, got ${s4.shelf.height}px`);
    for (const item of s4.items) {
      assert.ok(item.height >= 28, `every queued item must resist flex crushing (>= 28px), got ${item.height}px`);
    }

    // 3. AskQuestionDeck in side-by-side split: full spacious card (>= 180px), NEVER crushed to 64px!
    const sAsk = metrics.sideBySideAsk;
    assert.ok(sAsk.askH >= 180, `AskQuestionDeck in side-by-side split must be >= 180px (never 64px!), got ${sAsk.askH}px`);

    // 4. Upward popovers in side-by-side split: NEVER clipped by `.t3-composer-shell`!
    const sPop = metrics.sideBySidePopovers;
    assert.equal(sPop.shellOverflowY, "visible");
    assert.ok(sPop.popovers.slashPop.height >= 130, "slash-pop must render full height unclipped");
    assert.ok(sPop.popovers.usageCard.height >= 100, "usage-card must render full height unclipped");
    assert.ok(sPop.popovers.pinDrawer.height >= 110, "rt-pin-drawer must render full height unclipped");
    assert.equal(sPop.popovers.slashPop.hitInsidePopover, true, "slash-pop must be hit-testable above composer");

    // 5. Short vertical split (paneH=310): 1 full queued item intact + 0px model-btn overflow!
    const sv = metrics.shortVertical;
    assert.equal(sv.shellOverflowY, "visible");
    assert.ok(sv.shelf.scrollH <= sv.shelf.clientH + 1, "1-item queue shelf must not bisect at paneH=310");
    for (const btn of sv.modelBtns) {
      assert.ok(btn.overflowPx <= 1, `model button overflowed at paneH=310 by ${btn.overflowPx}px`);
    }

    // 6. Ultra-compact 3-way vertical split (paneH=198): 0px model-btn overflow AND 1st queued item intact!
    const uc = metrics.ultraCompact198;
    assert.equal(uc.shellOverflowY, "visible");
    assert.ok(uc.items[0].height >= 24, `1st queued item must stay >= 24px even at paneH=198, got ${uc.items[0].height}px`);
    assert.ok(
      uc.items[0].bottom <= uc.shelf.bottom + 1,
      `1st queued item must not be bisected by shelf bottom at paneH=198 (item=${uc.items[0].bottom}, shelf=${uc.shelf.bottom})`,
    );
    for (const btn of uc.modelBtns) {
      assert.ok(btn.overflowPx <= 1, `model/effort button must NOT overflow pane bottom at paneH=198 (overflow=${btn.overflowPx}px)`);
    }
  });

  test("B-317-UI-07 (static CSS dark-mode contrast guardrail): zero rules across apps/desktop/src/styles/*.css combine var(--primary) background with hardcoded white text", () => {
    const cssFiles = readdirSync(STYLES_DIR)
      .filter((name) => name.endsWith(".css"))
      .sort();
    assert.ok(cssFiles.length > 0, "expected desktop stylesheet files under apps/desktop/src/styles");

    const violations: Array<{ file: string; selector: string; body: string }> = [];

    for (const file of cssFiles) {
      const raw = readFileSync(path.join(STYLES_DIR, file), "utf8");
      // Strip CSS comments while preserving layout.
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "");

      // Walk every innermost declaration block `{ ... }` (handles @media / @container / @supports nesting cleanly).
      const stack: Array<{ headerStart: number; bracePos: number; hasChildBlock: boolean }> = [];
      let headerStart = 0;
      for (let i = 0; i < stripped.length; i += 1) {
        const ch = stripped[i]!;
        if (ch === "{") {
          if (stack.length > 0) stack[stack.length - 1]!.hasChildBlock = true;
          stack.push({ headerStart, bracePos: i, hasChildBlock: false });
          headerStart = i + 1;
        } else if (ch === "}") {
          const block = stack.pop();
          if (block && !block.hasChildBlock) {
            const selector = stripped.slice(block.headerStart, block.bracePos).trim();
            const body = stripped.slice(block.bracePos + 1, i);
            const hasPrimaryBg = /(?:^|;|\s)background(?:-color)?\s*:\s*[^;}]*var\(\s*--primary\b[^;}]*(?:;|$)/i.test(body);
            const hasHardWhite = /(?:^|;|\s)color\s*:\s*(?:#fff(?:fff)?(?![0-9a-f])|white\b)(?:\s*!important)?\s*(?:;|$)/i.test(body);
            if (hasPrimaryBg && hasHardWhite) {
              violations.push({
                file,
                selector: selector.replace(/\s+/g, " "),
                body: body.replace(/\s+/g, " ").trim(),
              });
            }
          }
          headerStart = i + 1;
        } else if (ch === ";" && stack.length === 0) {
          headerStart = i + 1;
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Dark-mode contrast regression: rules must use color: var(--on-primary) instead of hardcoded white on var(--primary) backgrounds: ${JSON.stringify(violations, null, 2)}`,
    );

    // Spot-check key fixed rules explicitly use `color: var(--on-primary)`.
    const appCss = readFileSync(path.join(STYLES_DIR, "app.css"), "utf8");
    const gitCss = readFileSync(path.join(STYLES_DIR, "git.css"), "utf8");
    const mediaCss = readFileSync(path.join(STYLES_DIR, "media-player.css"), "utf8");
    assert.match(appCss, /\.portal-mod-chip\.active\s*\{[^}]*background:\s*var\(--primary\);[^}]*color:\s*var\(--on-primary\);/s);
    assert.match(gitCss, /\.git-btn\.primary\s*\{[^}]*background:\s*var\(--primary\);[^}]*color:\s*var\(--on-primary\);/s);
    assert.match(mediaCss, /\.pk-vc-btn\.primary\s*\{[^}]*background:\s*var\(--primary\);[^}]*color:\s*var\(--on-primary\);/s);
  });

  test("B-317-UI-03 (runtime): resizeComposerTextarea reads computed maxHeight (84px), clamps height, and toggles overflowY = 'auto'", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        getComputedStyle: () => ({ maxHeight: "84px", minHeight: "30px" }),
      };

      const makeFakeTextarea = (opts: { value: string; scrollHeight: number; clientHeight?: number }) => {
        const el = {
          value: opts.value,
          scrollLeft: 0,
          scrollTop: 12,
          scrollHeight: opts.scrollHeight,
          clientHeight: opts.clientHeight ?? 36,
          style: { height: "36px", overflowY: "hidden" },
        };
        return el as unknown as HTMLTextAreaElement;
      };

      // 1. Overflowing multiline text (scrollHeight=180 > computed maxHeight=84): clamps to 84px + overflowY="auto".
      const overflowing = makeFakeTextarea({ value: "line1\nline2\nline3\nline4\nline5", scrollHeight: 180 });
      resizeComposerTextarea(overflowing, false);
      assert.equal(overflowing.style.height, "84px", "textarea height must clamp to computed CSS maxHeight (84px)");
      assert.equal(overflowing.style.overflowY, "auto", "textarea must enable overflowY='auto' when scrollHeight > 84");
      assert.equal(overflowing.scrollTop, 12, "scrollTop must be preserved while scrolling inside maxHeight");

      // 2. Short multiline text (scrollHeight=56 <= 84): exact height + overflowY="hidden".
      const fits = makeFakeTextarea({ value: "line1\nline2", scrollHeight: 56 });
      resizeComposerTextarea(fits, false);
      assert.equal(fits.style.height, "56px");
      assert.equal(fits.style.overflowY, "hidden");
      assert.equal(fits.scrollTop, 0);

      // 3. Active IME/voice composition (composing=true) when scrollHeight=160 > 84 and clientHeight=100: clamps down to 84px + overflowY="auto".
      const composing = makeFakeTextarea({ value: "正在语音输入很多行文本", scrollHeight: 160, clientHeight: 100 });
      resizeComposerTextarea(composing, true);
      assert.equal(composing.style.height, "84px");
      assert.equal(composing.style.overflowY, "auto");

      // 4. Cleared empty textarea resets to computed minHeight (30px) + overflowY="hidden".
      const empty = makeFakeTextarea({ value: "", scrollHeight: 140, clientHeight: 84 });
      resizeComposerTextarea(empty, false);
      assert.equal(empty.style.height, "30px");
      assert.equal(empty.style.overflowY, "hidden");
      assert.equal(empty.scrollTop, 0);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  test("B-317-UI-04/05/06 (runtime placement): computeUsagePortalPlacement, computeSlashPortalPlacement & computePinDrawerMaxHeightPx clamp cleanly inside 1024x680 / 2-row / 4-pane viewports", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const makeAnchor = (rect: { left: number; top: number; width: number; height: number }, paneBodyRect?: { top: number; height: number }) =>
      ({
        getBoundingClientRect: () => ({
          left: rect.left,
          top: rect.top,
          right: rect.left + rect.width,
          bottom: rect.top + rect.height,
          width: rect.width,
          height: rect.height,
        }),
        closest: (selector: string) =>
          selector === ".v3-pane-body" && paneBodyRect
            ? {
                getBoundingClientRect: () => ({
                  left: rect.left,
                  top: paneBodyRect.top,
                  right: rect.left + rect.width,
                  bottom: paneBodyRect.top + paneBodyRect.height,
                  width: rect.width,
                  height: paneBodyRect.height,
                }),
              }
            : null,
      }) as unknown as HTMLElement;

    const assertPlacementInViewport = (
      label: string,
      p: { left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null,
      vw: number,
      vh: number,
      minMarginX: number,
      minTopPx: number,
    ) => {
      assert.ok(p, `${label}: expected non-null placement`);
      assert.ok(p.left >= minMarginX, `${label}: left=${p.left} < ${minMarginX}`);
      assert.ok(p.left + p.width <= vw - minMarginX, `${label}: right=${p.left + p.width} > ${vw - minMarginX}`);
      assert.ok(p.maxHeight > 0, `${label}: maxHeight must be positive`);
      const effectiveTop = p.top !== undefined ? p.top : vh - (p.bottom ?? 0) - p.maxHeight;
      assert.ok(effectiveTop >= 0, `${label}: negative effective y=${effectiveTop}`);
      assert.ok(effectiveTop >= minTopPx, `${label}: effective top=${effectiveTop} < ${minTopPx}px`);
    };

    try {
      const VW = 1024;
      const VH = 680;
      (globalThis as { window?: unknown }).window = { innerWidth: VW, innerHeight: VH };

      // 1. 1024×680 single full-height pane (anchor near bottom).
      const singleAnchor = makeAnchor({ left: 260, top: 560, width: 720, height: 96 }, { top: 40, height: 640 });
      assertPlacementInViewport("usage-1024x680-single", computeUsagePortalPlacement(singleAnchor), VW, VH, 12, 12);
      assertPlacementInViewport("slash-1024x680-single", computeSlashPortalPlacement(singleAnchor), VW, VH, 8, 12);
      const pinSingle = computePinDrawerMaxHeightPx(singleAnchor);
      assert.ok(pinSingle !== null && pinSingle >= 120 && pinSingle <= 480 && 560 - pinSingle >= 18);

      // 2. 1024×680 2-row split: top row short pane (`top=220`), ultra-short top row (`top=150`), and bottom row (`top=570`).
      const twoRowTop = makeAnchor({ left: 12, top: 220, width: 996, height: 84 }, { top: 40, height: 280 });
      assertPlacementInViewport("usage-2row-top", computeUsagePortalPlacement(twoRowTop), VW, VH, 12, 12);
      assertPlacementInViewport("slash-2row-top", computeSlashPortalPlacement(twoRowTop), VW, VH, 8, 12);
      const pinTwoRowTop = computePinDrawerMaxHeightPx(twoRowTop);
      assert.ok(pinTwoRowTop !== null && pinTwoRowTop >= 120 && 220 - pinTwoRowTop >= 18, `pinTwoRowTop=${pinTwoRowTop}`);

      // Ultra-short top row where availAbove < 180px (usage falls back to top: 12px; slash falls back without negative y).
      const twoRowTight = makeAnchor({ left: 12, top: 150, width: 996, height: 70 }, { top: 40, height: 190 });
      const usageTight = computeUsagePortalPlacement(twoRowTight);
      assertPlacementInViewport("usage-2row-tight", usageTight, VW, VH, 12, 12);
      assert.equal(usageTight!.top, 12, "when availAbove < 180px, usage portal must clamp top to 12px");
      const slashTight = computeSlashPortalPlacement(twoRowTight);
      assertPlacementInViewport("slash-2row-tight", slashTight, VW, VH, 8, 8);
      const pinTight = computePinDrawerMaxHeightPx(twoRowTight);
      assert.ok(pinTight !== null && pinTight >= 80 && 150 - pinTight >= 18, `pinTight=${pinTight} must never produce negative y`);

      // 3. 1024×680 4-pane (2×2 grid): verify ALL 4 quadrants clamp cleanly inside viewport with zero negative y!
      const fourPaneQuadrants = [
        { name: "4pane-TL", rect: { left: 8, top: 232, width: 496, height: 80 }, pane: { top: 36, height: 292 } },
        { name: "4pane-TR", rect: { left: 520, top: 232, width: 496, height: 80 }, pane: { top: 36, height: 292 } },
        { name: "4pane-BL", rect: { left: 8, top: 572, width: 496, height: 80 }, pane: { top: 360, height: 304 } },
        { name: "4pane-BR", rect: { left: 520, top: 572, width: 496, height: 80 }, pane: { top: 360, height: 304 } },
      ];
      for (const q of fourPaneQuadrants) {
        const anchor = makeAnchor(q.rect, q.pane);
        assertPlacementInViewport(`usage-${q.name}`, computeUsagePortalPlacement(anchor), VW, VH, 12, 12);
        assertPlacementInViewport(`slash-${q.name}`, computeSlashPortalPlacement(anchor), VW, VH, 8, 12);
        const pinH = computePinDrawerMaxHeightPx(anchor);
        assert.ok(pinH !== null && pinH >= 80, `${q.name}: pinH=${pinH} must stay >= 80px`);
        assert.ok(q.rect.top - pinH >= 18, `${q.name}: pin drawer top (${q.rect.top - pinH}) must stay >= 18px (never negative y)`);
      }

      // Source contract check: both popovers portal into document.body when anchorRef is provided.
      const usageSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/AgentUsageCard.tsx"), "utf8");
      const slashSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/SlashCommandPopup.tsx"), "utf8");
      const pinSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/ChatRuntimePinBar.tsx"), "utf8");
      assert.match(usageSrc, /createPortal\(cardNode,\s*document\.body\)/);
      assert.match(slashSrc, /createPortal\(popupNode,\s*document\.body\)/);
      assert.match(pinSrc, /maxHeight:\s*`\$\{drawerMaxHeightPx\}px`/);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  test("B-317-UI-MOBILE: MobileAgentDetail seg==='info' guard, App.tsx dispatchPaneFind & HarmonyOS update skip, layout.ts tierFor wide HarmonyOS, PocketUI subtitle wrap", () => {
    // 1. MobileAgentDetail.tsx guards info branch explicitly with `seg === "info"` and wires mobile find button.
    const mobileDetailSrc = readFileSync(path.join(DESKTOP_ROOT, "src/mobile/MobileAgentDetail.tsx"), "utf8");
    assert.match(
      mobileDetailSrc,
      /\)\s*:\s*seg\s*===\s*"info"\s*\?\s*\(/,
      "MobileAgentDetail.tsx must guard the info tab branch with `seg === \"info\"`",
    );
    assert.match(mobileDetailSrc, /data-testid="mobile-detail-find-btn"/);
    assert.match(mobileDetailSrc, /dispatchPaneFind\(\{/);

    // 2. App.tsx wires `dispatchPaneFind` for mobile Cmd/Ctrl+F & skips GitHub auto-update + UpdatePrompt on HarmonyOS.
    const appSrc = readFileSync(path.join(DESKTOP_ROOT, "src/App.tsx"), "utf8");
    assert.match(appSrc, /import\s*\{[^}]*\bdispatchPaneFind\b[^}]*\}\s*from\s*"\.\/lib\/paneFind"/);
    assert.match(appSrc, /dispatchPaneFind\(\{\s*action:\s*"open"/);
    assert.match(
      appSrc,
      /if\s*\(\s*boot\s*!==\s*"ready"\s*\|\|\s*isH5Web\(\)\s*\|\|\s*isHarmony\(\)\s*\)\s*return;\s*return\s+startAutoUpdateChecks\(\);/s,
      "App.tsx must skip GitHub startAutoUpdateChecks() on HarmonyOS",
    );
    assert.match(
      appSrc,
      /\{!isH5Web\(\)\s*&&\s*!isHarmony\(\)\s*\?\s*<UpdatePrompt\s*\/>\s*:\s*null\}/,
      "App.tsx must skip <UpdatePrompt /> on HarmonyOS",
    );

    // 3. layout.ts `tierFor()` grants desktop layout tiers on wide HarmonyOS screens (>= 860px).
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = { PocketHarmony: {} };
      assert.equal(tierFor(390), "mobile", "HarmonyOS phone (<860px) stays mobile");
      assert.equal(tierFor(859), "mobile", "HarmonyOS 859px stays mobile");
      assert.equal(tierFor(860), "rail", "HarmonyOS >=860px unlocks desktop rail tier");
      assert.equal(tierFor(1100), "regular", "HarmonyOS >=1100px unlocks desktop regular tier");
      assert.equal(tierFor(1440), "wide", "HarmonyOS >=1440px unlocks desktop wide tier");
      assert.equal(tierFor(1200, "mobile"), "mobile", "HarmonyOS explicit mobile override is respected");
      assert.equal(tierFor(700, "desktop"), "rail", "HarmonyOS explicit desktop override is respected");
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }

    // 4. PocketUI.tsx does NOT apply single-line `truncate` on `pk-dialog-subtitle`, and app.css lets it wrap cleanly.
    const pocketUiSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/PocketUI.tsx"), "utf8");
    const subtitleMatch = /<Dialog\.Description\s+className="([^"]*pk-dialog-subtitle[^"]*)"/.exec(pocketUiSrc);
    assert.ok(subtitleMatch?.[1], "PocketUI.tsx must render Dialog.Description with pk-dialog-subtitle");
    assert.equal(
      /\btruncate\b/.test(subtitleMatch[1]),
      false,
      `pk-dialog-subtitle must not use single-line truncate class, got "${subtitleMatch[1]}"`,
    );
    const appCss = readFileSync(path.join(STYLES_DIR, "app.css"), "utf8");
    assert.match(appCss, /\.pk-dialog-subtitle\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  });
});
