import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DESKTOP_ROOT = path.join(REPO_ROOT, "apps/desktop");
const MOBILE_ROOT = path.join(REPO_ROOT, "apps/mobile");
const DESKTOP_PKG_URL = pathToFileURL(path.join(DESKTOP_ROOT, "package.json")).href;

const requireFromDesktop = createRequire(path.join(DESKTOP_ROOT, "package.json"));
const requireFromHostd = createRequire(path.join(REPO_ROOT, "apps/hostd/package.json"));
const ts = requireFromDesktop("typescript");
const WsClient = requireFromHostd("ws");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@herdr-pocket/")) {
      const pkgName = specifier.slice("@herdr-pocket/".length).split("/")[0]!;
      const pkgEntry = path.join(REPO_ROOT, "packages", pkgName, "src/index.ts");
      if (existsSync(pkgEntry)) {
        return { url: pathToFileURL(pkgEntry).href, shortCircuit: true };
      }
    }
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-v0315:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-v0315:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0315:tauri-noop", shortCircuit: true };
    if (/\.(css|png|jpg|jpeg|webp|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v0315:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (parentIsRepo && (specifier.startsWith("./") || specifier.startsWith("../"))) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      if (/\.js$/i.test(baseSpec!)) {
        const tsFs = fileURLToPath(new URL(baseSpec!.replace(/\.js$/i, ".ts"), context.parentURL));
        if (existsSync(tsFs)) {
          return { url: `${pathToFileURL(tsFs).href}${suffix}`, shortCircuit: true };
        }
      }
      if (!/\.[a-z0-9]+$/i.test(baseSpec!)) {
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
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-v0315:")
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
    if (url === "herdr-v0315:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-v0315:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v0315:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v0315:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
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
    return nextLoad(url, context);
  },
});

const React = requireFromDesktop("react");
const { renderToStaticMarkup } = requireFromDesktop("react-dom/server");

const { ChatRuntimePinBar, RadialTodoRing, RADIAL_RING_CIRCUMFERENCE, extractClientFallbackTodoList } = await import(
  pathToFileURL(path.join(DESKTOP_ROOT, "src/components/ChatRuntimePinBar.tsx")).href
);
const { publishClientFallbackTodoList, resetFloatingDockForTest } = await import(
  pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/floatingDock.ts")).href
);
const { InstanceRuntimePopover, InstanceRuntimePopoverContent } = await import(
  pathToFileURL(path.join(DESKTOP_ROOT, "src/components/InstanceRuntimePopover.tsx")).href
);
const { listGroup } = await import(pathToFileURL(path.join(DESKTOP_ROOT, "src/shell/agentInfo.ts")).href);
const { shallowEqualAgent } = await import(pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/relay.ts")).href);
const {
  reconcileOutgoingSends,
  interleaveOptimisticSends,
  filterTerminalQueuedItems,
  matchCoalescedOrEllipsizedSpan,
} = await import(pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/chatQueueLogic.ts")).href);
const { foldConvEvents, stripInternalAssistantMetaTags } = await import(
  pathToFileURL(path.join(DESKTOP_ROOT, "src/lib/chatFold.ts")).href
);
const { reconcileMobilePendingSends, matchMobilePendingMergedUserText } = await import(
  pathToFileURL(path.join(MOBILE_ROOT, "src/lib/mobileChatDedup.ts")).href
);
const { filterMobileTerminalQueuedItems, foldEvents: foldMobileConv, extractMobileTodoEntries } = await import(
  pathToFileURL(path.join(MOBILE_ROOT, "src/lib/chatFold.ts")).href
);
const { Host } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/host.ts")).href);
const { TodoProjection } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/runtime.ts")).href);
const { getAgentModels, setAgentModelAndThinking, clearModelsCacheForTest } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/models.ts")).href
);
const { chooseVisible, chooseOpenCodeModel, pickerRows } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/modelPicker.ts")).href
);
const { parseTerminalModelAndThinking } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages/protocol/src/index.ts")).href
);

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

/** Minimal zero-dep PNG RGBA decoder (supports standard 8-bit RGB/RGBA Chrome screenshots). */
function decodePngRgba(buf: Buffer): { width: number; height: number; pixels: Uint8Array } {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "valid PNG signature");
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatParts));
  const recon = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rowIn + x]!;
      const a = x >= bpp ? recon[rowOut + x - bpp]! : 0;
      const b = y > 0 ? recon[rowOut - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? recon[rowOut - stride + x - bpp]! : 0;
      let out = v;
      if (filter === 1) out = (v + a) & 0xff;
      else if (filter === 2) out = (v + b) & 0xff;
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (v + paeth(a, b, c)) & 0xff;
      recon[rowOut + x] = out;
    }
  }
  if (bpp === 4) return { width, height, pixels: recon };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i]!;
    rgba[j + 1] = recon[i + 1]!;
    rgba[j + 2] = recon[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, pixels: rgba };
}

async function runInHeadlessChrome<T>(
  chromeBin: string,
  html: string,
  viewport: { width: number; height: number; dpr?: number },
  fn: (cdp: (method: string, params?: Record<string, unknown>) => Promise<any>) => Promise<T>,
): Promise<T> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "hp-v0315-chrome-"));
  const fontsDir = path.join(DESKTOP_ROOT, "src/fonts");
  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0]!;
    if (urlPath.startsWith("/fonts/")) {
      const f = path.join(fontsDir, path.basename(urlPath));
      if (existsSync(f)) {
        res.writeHead(200, { "Content-Type": "font/woff2" });
        res.end(readFileSync(f));
        return;
      }
    }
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
      const msg = JSON.parse(raw.toString("utf8")) as { id?: number; method?: string; result?: any; error?: { message?: string } };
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
      new Promise<any>((res, rej) => {
        const id = ++cdpId;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
    await cdp("Page.enable");
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.dpr ?? 1,
      mobile: false,
    });
    const loaded = new Promise<void>((r) => loadWaiters.push(r));
    await cdp("Page.navigate", { url: `http://127.0.0.1:${httpPort}/` });
    await Promise.race([loaded, new Promise((r) => setTimeout(r, 5_000))]);
    return await fn(cdp);
  } finally {
    try { ws?.terminate(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    await new Promise<void>((r) => server.close(() => r()));
    try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 }); } catch {}
  }
}

const CSS_BUNDLE = [
  readFileSync(path.join(DESKTOP_ROOT, "src/styles/tokens.css"), "utf8").replace(/\.\.\/fonts\//g, "/fonts/"),
  readFileSync(path.join(DESKTOP_ROOT, "src/styles/app.css"), "utf8"),
  readFileSync(path.join(DESKTOP_ROOT, "src/styles/shell.css"), "utf8"),
  readFileSync(path.join(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8"),
  readFileSync(path.join(DESKTOP_ROOT, "src/styles/runtime-dock.css"), "utf8"),
].join("\n");

function makeProc(idx: number) {
  const names = ["agy", "npm exec rea-agents@6.4.0 mcp", "Python", "node", "vite-dev-server", "cargo-build"];
  const cmds = [
    "/home/demo/.local/lib/agy-update-guard/known-good/agy --workspace /tmp/project-gypq",
    "npm exec rea-agents@6.4.0 mcp --project /tmp/project-gypq --graphql-proxy",
    "/opt/homebrew/Cellar/python@3.14/Python -u /tmp/typography_gypq_check.py",
    "node /tmp/hostd/index.js --profile=gypq_" + "p".repeat(140),
  ];
  return {
    pid: 91000 + idx,
    ppid: 90000,
    name: names[idx % names.length]!,
    command: cmds[idx % cmds.length]!,
    state: "running",
    cpuPct: 4.5,
    rssKb: 128000,
    ports: idx === 0 ? [5173] : [],
  };
}

function makeTodoList(total: number, completed: number, inProgress: number) {
  const items = Array.from({ length: total }, (_, i) => ({
    id: `t-${i + 1}`,
    content: `Task step ${i + 1} verifying layout geometry and typography gypq`,
    activeForm: i >= completed && i < completed + inProgress ? "Running real browser check…" : undefined,
    status: i < completed ? "completed" : i < completed + inProgress ? "in_progress" : "pending",
    priority: i === 0 ? "high" : "medium",
  }));
  return {
    source: "todo_write",
    updatedAt: 1_700_000_000_000,
    summary: {
      total,
      completed,
      inProgress,
      pending: total - completed - inProgress,
      cancelled: 0,
    },
    items,
  };
}

function makeUiAgent(id: string, opts: { procs?: any[]; todos?: any; ports?: any[]; subs?: number; subsWorking?: number; status?: string }) {
  return {
    key: `dev-local/hc:${id}`,
    localId: id,
    deviceId: "dev-local",
    source: "hc",
    harness: "antigravity",
    title: `Agent ${id}`,
    status: opts.status ?? "working",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    listeningPorts: opts.ports ?? [],
    subagents: opts.subs ?? 0,
    subagentsWorking: opts.subsWorking ?? 0,
    runtime: {
      processes: opts.procs ?? [],
      ...(opts.todos ? { todoList: opts.todos } : {}),
    },
  };
}

// ============================================================================
// PILLAR 1: REAL HEADLESS CHROME NEGATIVE CONTROL + FULL GEOMETRY & PIXEL GATE
// ============================================================================

describe("B-315-UI-01..02: Real Headless Chrome Runtime UI Layout, Concentric Ring & Descender Pixel Gate", () => {
  test("B-315-UI-01: Negative-control proof — real Chrome harness actively catches v0.3.14 flex crush, active-row occlusion, dual-arc split & fill-box pivot detachment", async (t) => {
    const chrome = findSystemChrome();
    if (!chrome) {
      if (process.platform === "darwin") assert.fail("Chrome binary not found on macOS");
      t.skip("Chromium binary not installed in this Linux CI container");
      return;
    }

    const negHtml = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; font-family: -apple-system, sans-serif; }
  /* Exact v0.3.14 broken rules reproduced as negative control */
  .broken-drawer { display: flex; flex-direction: column; gap: 4px; max-height: 184px; overflow-y: auto; overflow-x: hidden; width: 620px; padding: 8px; border: 1px solid #ccc; }
  .broken-head { height: 30px; flex: none; }
  .broken-list { display: flex; flex-direction: column; gap: 4px; overflow-x: hidden; }
  .broken-proc-row { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; overflow: hidden; }
  .broken-todo-row { display: flex; align-items: flex-start; gap: 8px; padding: 6px 8px; }
  .broken-todo-row.is-active { position: relative; overflow: hidden; }
  /* Exact v0.3.14 broken SVG fill-box pivot */
  .broken-ring { display: inline-flex; width: 14px; height: 14px; }
  .broken-ring svg { width: 14px; height: 14px; }
  .broken-track { fill: none; stroke: #ccc; stroke-width: 1.7; }
  .broken-arc { fill: none; stroke: #2563eb; stroke-width: 1.85; transform-box: fill-box; transform-origin: 8px 8px; }
</style></head><body>
  <div id="broken-procs" class="broken-drawer">
    <div class="broken-head">Header</div>
    <div class="broken-list">
      ${Array.from({ length: 6 }, (_, i) => `<button class="broken-proc-row"><div>proc-${i}</div><div>/path/to/proc-${i}</div></button>`).join("")}
    </div>
  </div>
  <div id="broken-todos" class="broken-drawer">
    <div class="broken-head">Todos</div>
    <div class="broken-list">
      <div class="broken-todo-row">Done 1</div>
      <div class="broken-todo-row is-active" id="broken-active">Active row crushed by overflow:hidden</div>
      <div class="broken-todo-row">Pending 3</div>
      <div class="broken-todo-row">Pending 4</div>
      <div class="broken-todo-row">Pending 5</div>
      <div class="broken-todo-row">Pending 6</div>
    </div>
  </div>
  <span id="broken-ring" class="broken-ring">
    <svg viewBox="0 0 16 16">
      <circle class="broken-track" cx="8" cy="8" r="5.6" />
      <circle class="broken-arc" id="broken-arc-1" cx="8" cy="8" r="5.6" stroke-dasharray="11 25" />
      <circle class="broken-arc" id="broken-arc-2" cx="8" cy="8" r="5.6" stroke-dasharray="9 27" />
    </svg>
  </span>
</body></html>`;

    const res = await runInHeadlessChrome(chrome, negHtml, { width: 900, height: 700 }, async (cdp) => {
      const ev = await cdp("Runtime.evaluate", {
        expression: `(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const procHeights = [...document.querySelectorAll('#broken-procs .broken-proc-row')].map(el => el.getBoundingClientRect().height);
          const activeTodoH = document.getElementById('broken-active').getBoundingClientRect().height;
          const track = document.querySelector('#broken-ring .broken-track');
          const arc1 = document.getElementById('broken-arc-1');
          const arcCount = document.querySelectorAll('#broken-ring .broken-arc').length;
          const tr = track.getBoundingClientRect();
          const tcx = tr.left + tr.width / 2, tcy = tr.top + tr.height / 2;
          let maxDrift = 0;
          for (const deg of [0, 90, 180, 270]) {
            arc1.style.transform = 'rotate(' + deg + 'deg)';
            const ar = arc1.getBoundingClientRect();
            const d = Math.hypot((ar.left + ar.width / 2) - tcx, (ar.top + ar.height / 2) - tcy);
            if (d > maxDrift) maxDrift = d;
          }
          return { minProcH: Math.min(...procHeights), activeTodoH, arcCount, maxDrift };
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      return ev.result.value as { minProcH: number; activeTodoH: number; arcCount: number; maxDrift: number };
    });

    assert.ok(res.minProcH < 28, `negative control must detect v0.3.14 6-proc flex crush (<28px), got ${res.minProcH}`);
    assert.ok(res.activeTodoH < 22, `negative control must detect v0.3.14 active-todo crush (<22px), got ${res.activeTodoH}`);
    assert.equal(res.arcCount, 2, "negative control must detect dual-arc split (2 arcs)");
    assert.ok(res.maxDrift > 1.5, `negative control must detect fill-box pivot detachment (>1.5px), got ${res.maxDrift}`);
  });

  test("B-315-UI-02: Real Headless Chrome Light & Dark, 640px & 420px — zero flex squish, zero row overlap, sticky scroll-to-last, 0px descender pixel clip, single concentric proportional ring & zero MISSING probes", async (t) => {
    const chrome = findSystemChrome();
    if (!chrome) {
      if (process.platform === "darwin") assert.fail("Chrome binary not found on macOS");
      t.skip("Chromium binary not installed in this Linux CI container");
      return;
    }

    const samplePorts = [
      { port: 5173, host: "127.0.0.1", protocol: "http", pid: 91000, processName: "vite", url: "http://127.0.0.1:5173", source: "direct" },
    ];
    const agent3 = makeUiAgent("p3", { procs: Array.from({ length: 3 }, (_, i) => makeProc(i)) });
    const agent6 = makeUiAgent("p6", { procs: Array.from({ length: 6 }, (_, i) => makeProc(i)) });
    const agent12 = makeUiAgent("p12", { procs: Array.from({ length: 12 }, (_, i) => makeProc(i)) });
    const agentTodo1of6 = makeUiAgent("t16", {
      todos: makeTodoList(6, 1, 1),
      procs: Array.from({ length: 3 }, (_, i) => makeProc(i)),
      ports: samplePorts,
      subs: 23,
      subsWorking: 3,
    });
    const agentTodoDone = makeUiAgent("td", {
      todos: makeTodoList(5, 5, 0),
      procs: [],
      ports: [],
      subs: 23,
      subsWorking: 0,
      status: "idle",
    });
    const agentTodo0Live = makeUiAgent("t0", { todos: makeTodoList(5, 0, 1), procs: [] });
    const agentTodo12 = makeUiAgent("t12", { todos: makeTodoList(12, 2, 1), procs: [] });
    const agentTodo20 = makeUiAgent("t20", { todos: makeTodoList(20, 6, 1), procs: [] });

    const renderPin = (agent: any, defaultExpanded: boolean) =>
      renderToStaticMarkup(React.createElement(ChatRuntimePinBar, { agent, defaultExpanded }));
    const renderTopRail = (agent: any) =>
      renderToStaticMarkup(
        React.createElement(InstanceRuntimePopover, {
          agent,
          isLocalHost: true,
          open: false,
          onOpenChange: () => {},
        }),
      );
    const renderPop = (agent: any, activeTab: string) =>
      renderToStaticMarkup(
        React.createElement(InstanceRuntimePopoverContent, {
          agent,
          activeTab,
          onSelectTab: () => {},
          onRefreshActiveTab: () => {},
          refreshing: false,
          ports: agent.listeningPorts ?? [],
          portsLoading: false,
          portsUnsupported: false,
          portQuery: "",
          onPortQueryChange: () => {},
          portProtocolFilter: "all",
          onPortProtocolFilterChange: () => {},
          cwdGroupOpen: true,
          onToggleCwdGroup: () => {},
          isLocalHost: true,
          portOpenUi: { port: null, phase: "idle" },
          stoppingPort: null,
          onOpenPreview: () => {},
          onCopyUrl: () => {},
          onStopPort: () => {},
          processes: agent.runtime?.processes ?? [],
          procQuery: "",
          onProcQueryChange: () => {},
          runtimeLoading: false,
          runtimeUnsupported: false,
          todoList: agent.runtime?.todoList ?? null,
          todoFilter: "all",
          onTodoFilterChange: () => {},
          subs: [],
          filteredSubs: [],
          subTotalCount: agent.subagents ?? 0,
          workingCount: agent.subagentsWorking ?? 0,
          subsLoading: false,
          showSubsTab: true,
          subQuery: "",
          onSubQueryChange: () => {},
          onlyWorking: false,
          onToggleOnlyWorking: () => {},
          expanded: new Set(),
          childrenMap: {},
          loadingMap: {},
          now: 1_700_000_000_000,
          onToggleBranch: () => {},
          onSelectSub: () => {},
          onOpenAside: () => {},
          closeMenu: () => {},
        }),
      );

    for (const theme of ["light", "dark"] as const) {
      const html = `<!doctype html>
<html data-theme="${theme}"><head><meta charset="utf-8" /><style>
${CSS_BUNDLE}
html, body { height: auto !important; overflow: visible !important; padding: 16px; background: var(--page); color: var(--ink); }
.stage { position: relative; height: 520px; display: flex; flex-direction: column; justify-content: flex-end; margin-bottom: 16px; }
.head-mock { display: flex; padding: 6px; container-type: inline-size; container-name: panehead; width: 520px; margin-bottom: 8px; }
.desc-pair { display: flex; gap: 24px; padding: 12px; background: var(--surface); }
.desc-box { width: 420px; padding: 6px 8px; background: var(--surface); }
.desc-visible { overflow: visible !important; text-overflow: clip !important; }
</style></head><body>
  <div class="head-mock" data-case="rail-active">${renderTopRail(agentTodo1of6)}</div>
  <div class="head-mock" data-case="rail-idle">${renderTopRail(agentTodoDone)}</div>
  <div data-case="pin-0live" style="width: 420px">${renderPin(agentTodo0Live, false)}</div>
  <div data-case="ring-1of6">${renderToStaticMarkup(React.createElement(RadialTodoRing, { size: 14, pct: 17, live: true, done: false, indeterminate: false }))}</div>
  <div data-case="ring-2of5">${renderToStaticMarkup(React.createElement(RadialTodoRing, { size: 14, pct: 40, live: true, done: false, indeterminate: false }))}</div>
  <div class="stage" data-case="drawer-6todos" style="width: 640px">${renderPin(agentTodo1of6, true)}</div>
  <div class="stage" data-case="drawer-12todos-narrow" style="width: 420px">${renderPin(agentTodo12, true)}</div>
  <div class="stage" data-case="drawer-20todos-narrow" style="width: 420px">${renderPin(agentTodo20, true)}</div>
  <div data-case="pop-procs-3" style="width: 640px; max-height: 320px; display: flex; flex-direction: column;">${renderPop(agent3, "processes")}</div>
  <div data-case="pop-procs" style="width: 420px; max-height: 320px; display: flex; flex-direction: column;">${renderPop(agent6, "processes")}</div>
  <div data-case="pop-procs-12" style="width: 420px; max-height: 320px; display: flex; flex-direction: column;">${renderPop(agent12, "processes")}</div>
  <div data-case="pop-todos" style="width: 420px; max-height: 320px; display: flex; flex-direction: column;">${renderPop(agentTodo1of6, "todos")}</div>
  <div class="desc-pair">
    <div class="desc-box"><div id="desc-clipped" class="rt-proc-cmd mono truncate">agy known-good/agy npm rea-agents@6.4.0 mcp python3_gypq</div></div>
    <div class="desc-box"><div id="desc-ref" class="rt-proc-cmd mono desc-visible">agy known-good/agy npm rea-agents@6.4.0 mcp python3_gypq</div></div>
  </div>
</body></html>`;

      const report = await runInHeadlessChrome(chrome, html, { width: 1200, height: 2200, dpr: 2 }, async (cdp) => {
        const evalRes = await cdp("Runtime.evaluate", {
          expression: `(async () => {
            await document.fonts.ready;
            // Wait past 190ms rtPinDrawerFloatUp entrance animation before geometry assertions
            await new Promise(r => setTimeout(r, 260));
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

            const drawers = [];
            for (const stage of document.querySelectorAll('[data-case^="drawer-"]')) {
              const id = stage.getAttribute('data-case');
              const drawer = stage.querySelector('.rt-pin-drawer');
              const head = stage.querySelector('.rt-pin-drawer-head');
              const procRows = [...stage.querySelectorAll('.rt-pin-proc-row')];
              const todoRows = [...stage.querySelectorAll('.rt-pin-todo-row')];
              const rows = procRows.length ? procRows : todoRows;
              const rects = rows.map(r => r.getBoundingClientRect());
              let maxOverlap = 0;
              for (let i = 0; i < rects.length - 1; i++) {
                const ov = rects[i].bottom - rects[i + 1].top;
                if (ov > maxOverlap) maxOverlap = ov;
              }
              const activeRow = stage.querySelector('.rt-pin-todo-row.is-active');
              // Scroll all the way to bottom and verify sticky header + last row reachability
              drawer.scrollTop = drawer.scrollHeight;
              await new Promise(r => requestAnimationFrame(r));
              const dr = drawer.getBoundingClientRect();
              const hr = head.getBoundingClientRect();
              const lr = rows[rows.length - 1].getBoundingClientRect();
              const stickyDelta = Math.abs(hr.top - dr.top);
              const lastRowVisible = lr.top >= hr.bottom - 1 && lr.bottom <= dr.bottom + 1.5;
              drawer.scrollTop = 0;

              drawers.push({
                id,
                horizOverflow: drawer.scrollWidth - drawer.clientWidth,
                minRowH: Math.min(...rects.map(r => r.height)),
                activeTodoH: activeRow ? activeRow.getBoundingClientRect().height : null,
                maxOverlap,
                stickyDelta,
                lastRowVisible,
                isProc: procRows.length > 0,
              });
            }

            // Measure EVERY .rt-radial-ring: arc count === 1 AND actual <circle> center drift <= 0.5px
            const rings = [];
            const angles = [0, 45, 90, 135, 180, 270];
            for (const ring of document.querySelectorAll('.rt-radial-ring')) {
              const track = ring.querySelector('.rt-radial-track');
              const arcs = [...ring.querySelectorAll('circle:not(.rt-radial-track)')];
              const spinLayer = ring.querySelector('.rt-radial-spin-layer');
              const activeCircle = spinLayer ? spinLayer.querySelector('circle') : arcs[0];
              let maxCircleDrift = 0;
              if (spinLayer && track && activeCircle) {
                const origAnim = spinLayer.style.animation;
                const origTf = spinLayer.style.transform;
                spinLayer.style.animation = 'none';
                const tr = track.getBoundingClientRect();
                const tcx = tr.left + tr.width / 2, tcy = tr.top + tr.height / 2;
                for (const deg of angles) {
                  spinLayer.style.transform = 'rotate3d(0, 0, 1, ' + deg + 'deg)';
                  const cr = activeCircle.getBoundingClientRect();
                  const d = Math.hypot((cr.left + cr.width / 2) - tcx, (cr.top + cr.height / 2) - tcy);
                  if (d > maxCircleDrift) maxCircleDrift = d;
                }
                spinLayer.style.animation = origAnim;
                spinLayer.style.transform = origTf;
              }
              rings.push({
                cls: ring.className,
                arcCount: arcs.length,
                hasSpinLayer: Boolean(spinLayer),
                dashArray: activeCircle ? activeCircle.getAttribute('stroke-dasharray') : null,
                maxCircleDrift,
              });
            }

            const dash1of6 = document.querySelector('[data-case="ring-1of6"] .rt-radial-arc')?.getAttribute('stroke-dasharray') || '';
            const dash2of5 = document.querySelector('[data-case="ring-2of5"] .rt-radial-arc')?.getAttribute('stroke-dasharray') || '';

            const getAnim = (sel) => {
              const el = document.querySelector(sel);
              return el ? getComputedStyle(el).animationName : 'MISSING';
            };
            const animations = {
              livePort: getAnim('[data-case="rail-active"] .rt-ic-live-port'),
              liveProc: getAnim('[data-case="rail-active"] .rt-ic-live-proc'),
              liveSub: getAnim('[data-case="rail-active"] .rt-ic-live-sub'),
              idleSubIcon: getAnim('[data-case="rail-idle"] [data-testid="inst-tab-btn-subs"] svg'),
              activeTodoSpin: getAnim('[data-case="drawer-6todos"] .rt-todo-ic.is-active'),
              doneTodoIcon: getAnim('[data-case="drawer-6todos"] .rt-todo-ic.is-done'),
              spinLayer: getAnim('[data-case="pin-0live"] .rt-radial-spin-layer'),
              activeTodoSheen: (() => {
                const el = document.querySelector('[data-case="drawer-6todos"] .rt-pin-todo-row.is-active');
                return el ? getComputedStyle(el, '::after').animationName : 'MISSING';
              })(),
            };

            const strikethroughs = [...document.querySelectorAll('.rt-pin-todo-row.is-done .rt-todo-text, .rt-todo-row.is-done .rt-todo-text')]
              .map(el => getComputedStyle(el).textDecorationLine);

            // Range text-box descender check + coordinates for pixel diff crop
            const clippedEl = document.getElementById('desc-clipped');
            const refEl = document.getElementById('desc-ref');
            const rClip = document.createRange();
            rClip.selectNodeContents(clippedEl);
            const textRect = rClip.getBoundingClientRect();
            const boxRect = clippedEl.getBoundingClientRect();
            const refRect = refEl.getBoundingClientRect();

            return {
              drawers,
              rings,
              dash1of6,
              dash2of5,
              animations,
              strikethroughs,
              descRangeOverflowY: textRect.bottom - boxRect.bottom,
              clipBox: { x: Math.floor(boxRect.left), y: Math.floor(boxRect.top), width: Math.ceil(boxRect.width), height: Math.ceil(boxRect.height) + 4 },
              refBox: { x: Math.floor(refRect.left), y: Math.floor(refRect.top), width: Math.ceil(refRect.width), height: Math.ceil(refRect.height) + 4 },
            };
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        const data = evalRes.result.value;

        // Real PNG pixel diff between overflow:hidden `.rt-proc-cmd` and overflow:visible reference
        const shotClip = await cdp("Page.captureScreenshot", { format: "png", clip: { ...data.clipBox, scale: 2 } });
        const shotRef = await cdp("Page.captureScreenshot", { format: "png", clip: { ...data.refBox, scale: 2 } });
        const imgClip = decodePngRgba(Buffer.from(shotClip.data, "base64"));
        const imgRef = decodePngRgba(Buffer.from(shotRef.data, "base64"));
        let diffPixels = 0;
        const n = Math.min(imgClip.pixels.length, imgRef.pixels.length);
        for (let i = 0; i < n; i += 4) {
          if (
            Math.abs(imgClip.pixels[i]! - imgRef.pixels[i]!) > 3 ||
            Math.abs(imgClip.pixels[i + 1]! - imgRef.pixels[i + 1]!) > 3 ||
            Math.abs(imgClip.pixels[i + 2]! - imgRef.pixels[i + 2]!) > 3
          ) {
            diffPixels += 1;
          }
        }
        return { ...data, descenderDiffPixels: diffPixels };
      });

      // Anti-vacuity + every single geometry & visual assertion
      assert.ok(report.rings.length >= 8, `${theme}: expected >= 8 radial rings checked, got ${report.rings.length}`);
      for (const ring of report.rings) {
        assert.equal(ring.arcCount, 1, `${theme}: radial ring (${ring.cls}) must render ONE single unified arc (never dual fixed+moving), got ${ring.arcCount}`);
        assert.ok(ring.maxCircleDrift <= 0.5, `${theme}: actual <circle> center drift (${ring.cls}) must be <=0.5px, got ${ring.maxCircleDrift}`);
      }
      // Honest proportional sweep: 1/6 (17%) < 22% of circumference, 2/5 (40%) > 1/6
      const arc1of6 = Number(report.dash1of6.split(/\s+/)[0]);
      const arc2of5 = Number(report.dash2of5.split(/\s+/)[0]);
      assert.ok(arc1of6 > 0 && arc1of6 / RADIAL_RING_CIRCUMFERENCE < 0.22, `${theme}: 1/6 arc must stay honest (~17%), got ${arc1of6}/${RADIAL_RING_CIRCUMFERENCE}`);
      assert.ok(arc2of5 > arc1of6 * 1.8, `${theme}: 2/5 arc (${arc2of5}) must visibly exceed 1/6 arc (${arc1of6})`);

      for (const d of report.drawers) {
        assert.equal(d.horizOverflow, 0, `${theme} ${d.id}: zero horizontal scrollbar (overflow=${d.horizOverflow})`);
        assert.ok(d.maxOverlap <= 0.5, `${theme} ${d.id}: zero row overlap (maxOverlap=${d.maxOverlap})`);
        assert.ok(d.minRowH >= (d.isProc ? 42 : 26), `${theme} ${d.id}: row must never crush (minRowH=${d.minRowH})`);
        if (d.activeTodoH !== null) {
          assert.ok(d.activeTodoH >= 26, `${theme} ${d.id}: active todo row must never crush/occlude (${d.activeTodoH})`);
        }
        assert.ok(d.stickyDelta <= 1.5, `${theme} ${d.id}: sticky drawer header drifted ${d.stickyDelta}px on scroll`);
        assert.equal(d.lastRowVisible, true, `${theme} ${d.id}: scrolling to bottom must make last row fully reachable`);
      }

      assert.ok(report.descRangeOverflowY <= 0.5, `${theme}: .rt-proc-cmd text rect overflowed bottom by ${report.descRangeOverflowY}px`);
      assert.equal(report.descenderDiffPixels, 0, `${theme}: pixel-level descender diff between overflow:hidden and overflow:visible must be 0, got ${report.descenderDiffPixels}`);

      assert.equal(report.animations.livePort, "instRailBeacon", `${theme}: livePort anim`);
      assert.equal(report.animations.liveProc, "instRailWave", `${theme}: liveProc anim`);
      assert.equal(report.animations.liveSub, "instRailAgentLive", `${theme}: liveSub anim`);
      assert.equal(report.animations.idleSubIcon, "none", `${theme}: idleSubIcon must be calm (never MISSING or spinning)`);
      assert.equal(report.animations.activeTodoSpin, "rtPinSpin", `${theme}: activeTodoSpin anim`);
      assert.equal(report.animations.doneTodoIcon, "none", `${theme}: doneTodoIcon must be calm`);
      assert.equal(report.animations.spinLayer, "rtPinSpin", `${theme}: spinLayer anim`);
      assert.equal(report.animations.activeTodoSheen, "rtTodoRowSheen", `${theme}: activeTodoSheen anim`);
      assert.ok(report.strikethroughs.length > 0 && report.strikethroughs.every((s: string) => s === "none"), `${theme}: zero line-through on completed todos`);
    }
  });
});

// ============================================================================
// PILLAR 2: HOST -> DESKTOP SIDEBAR STATUS ALIGNMENT & RUNTIME SHALLOW-EQUAL
// ============================================================================

describe("B-315-STATUS-01..04: Antigravity Host->Sidebar Status Alignment & Runtime Store Propagation", () => {
  const IDLE_FOOTER_SCREEN = [
    "● [15:16:07] npm test running",
    "────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────",
    "Gemini 4 Neon (XHigh) · 12% ctx · idle",
  ].join("\n");

  function makeStatusHostFixture() {
    const host = new Host({
      config: { server: "http://127.0.0.1:1", token: "test", deviceId: "dev-local" },
      readOnly: true,
      log: () => {},
    });
    const h = host as any;
    h.sources = ["hc", "uniflo"];
    h.deviceId = "dev-local";
    h.hc.terminals = new Map([
      [
        "t3qk",
        {
          address: "t3qk",
          state: "live",
          cwd: "/tmp/proj",
          turn: 34,
          labels: { "herdr.seen": "34" },
          status: { app: "antigravity", state: "working" },
          status_ms: 1_700_000_000_000,
          foreground: { pid: 55123, argv: ["agy"], cwd: "/tmp/proj" },
        },
      ],
    ]);
    h.uniflo.sessions = [
      {
        key: "antigravity:sess-t3qk",
        harness: "antigravity",
        cwd: "/tmp/proj",
        title: "Working Session",
        status: "work",
        pid: 55123,
        started_at: 1_700_000_000_000,
        updated_at: 1_700_000_050_000,
      },
    ];
    h.uniflo.rootSessionKey = (k: string) => (k === "antigravity:sub-1" ? "antigravity:sess-t3qk" : k);
    h.agents = h.collect();
    return { host, h };
  }

  test("B-315-STATUS-01: late-arriving stale idle-footer screen scan MUST NOT demote agent to sidebar 'idle' when same-session tool_call arrives mid-scan", async () => {
    const { h } = makeStatusHostFixture();
    let resolveSnap!: (v: { text: string; altScreen: boolean }) => void;
    h.hc.snapshotWithMeta = () => new Promise((r) => { resolveSnap = r; });

    const scanPromise = h.refreshScreenQueues();
    await new Promise((r) => setTimeout(r, 15));

    // Same-session foreground tool_call arrives BEFORE the old screen read finishes
    h.observeLiveSessionEvent("antigravity:sess-t3qk", {
      id: "ev-1",
      session: "antigravity:sess-t3qk",
      ts: Date.now(),
      kind: "tool_call",
      call_id: "call-1",
      name: "read_file",
      input: { Path: "/tmp/a.png" },
    });

    // Now the stale idle-footer snapshot finally arrives
    resolveSnap({ text: IDLE_FOOTER_SCREEN, altScreen: false });
    await scanPromise;

    const agents = h.collect();
    const t3qk = agents.find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "working", "stale screen scan must not demote live working turn");
    assert.equal(
      listGroup(t3qk, { "dev-local": { id: "dev-local", name: "Mac", kind: "host", online: true } }),
      "working",
      "Desktop sidebar must place t3qk in '运行中' (working), never '空闲' (idle)",
    );
  });

  test("B-315-STATUS-02: previously demoted falseWorking immediately recovers to 'working' on same-session live event (even with identical rawSig) and cleanly demotes again after turn_end", async () => {
    const { h } = makeStatusHostFixture();
    h.hc.snapshotWithMeta = async () => ({ text: IDLE_FOOTER_SCREEN, altScreen: false });

    // 1. Before any foreground turn event, idle footer + seen turn cleanly demotes to idle
    await h.refreshScreenQueues();
    let t3qk = h.collect().find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "idle", "baseline background-only idle footer demotes to idle");

    // 2. Same-session live reasoning/tool_call arrives with unchanged hc rawSig -> immediate recovery!
    h.agents = h.collect();
    h.observeLiveSessionEvent("antigravity:sess-t3qk", {
      id: "ev-2",
      session: "antigravity:sess-t3qk",
      ts: Date.now(),
      kind: "reasoning",
      text: "Analyzing real browser screenshots",
    });
    t3qk = h.collect().find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "working", "same-session foreground event must clear falseWorking immediately");
    assert.equal(listGroup(t3qk, { "dev-local": { id: "dev-local", name: "Mac", kind: "host", online: true } }), "working");

    // 3. While foreground turn is open (no turn_end), even another transient idle-footer scan cannot demote
    await h.refreshScreenQueues();
    t3qk = h.collect().find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "working", "active foreground turn must veto transient idle-footer demotion");

    // 4. Once turn_end arrives, genuine background-only idle footer cleanly demotes again
    h.agents = h.collect();
    h.observeLiveSessionEvent("antigravity:sess-t3qk", {
      id: "ev-3",
      session: "antigravity:sess-t3qk",
      ts: Date.now(),
      kind: "turn_end",
    });
    await h.refreshScreenQueues();
    t3qk = h.collect().find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "idle", "after turn_end, genuine idle footer with background task must demote cleanly");
  });

  test("B-315-STATUS-03: subagent tool_call must NOT lock parent foreground turn, and shallowEqualAgent propagates runtime/runtimeRevision changes", async () => {
    const { h } = makeStatusHostFixture();
    h.hc.snapshotWithMeta = async () => ({ text: IDLE_FOOTER_SCREEN, altScreen: false });

    // Subagent event on child session key must NOT mark parent foreground turn active
    h.observeLiveSessionEvent("antigravity:sub-1", {
      id: "ev-sub",
      session: "antigravity:sub-1",
      ts: Date.now(),
      kind: "tool_call",
      call_id: "sub-call",
      name: "read_file",
      input: {},
    });
    await h.refreshScreenQueues();
    const t3qk = h.collect().find((a: any) => a.localId === "t3qk");
    assert.equal(t3qk.status, "idle", "child subagent event must not mark parent foreground turn active");

    // shallowEqualAgent detects runtime process / todo / revision changes even with identical updatedAt
    const a1 = makeUiAgent("x1", { procs: [makeProc(0)], todos: makeTodoList(5, 1, 1) });
    const a2 = makeUiAgent("x1", { procs: [makeProc(0), makeProc(1)], todos: makeTodoList(5, 1, 1) });
    const a3 = makeUiAgent("x1", { procs: [makeProc(0)], todos: makeTodoList(5, 2, 1) });
    assert.equal(shallowEqualAgent(a1, a2), false, "process list growth must invalidate shallowEqualAgent");
    assert.equal(shallowEqualAgent(a1, a3), false, "todo progress change must invalidate shallowEqualAgent");
    assert.equal(shallowEqualAgent({ ...a1, runtimeRevision: 1 }, { ...a1, runtimeRevision: 2 }), false, "runtimeRevision bump must invalidate shallowEqualAgent");
  });
});

// ============================================================================
// PILLAR 3: COALESCED MULTI-MESSAGE & ELLIPSIZED QUEUE DEDUP + XML STRIPPING
// ============================================================================

describe("B-315-DEDUP-01..03: Eliminating Merged/Ellipsized Duplicate User Bubbles & Leaked Codex Citation XML", () => {
  test("B-315-DEDUP-01: Exact image-1796802692959 repro — ellipsized TUI inject + concatenated 2nd prompt collapse into 1 bubble on Desktop & Mobile, preserving '继续' x2", () => {
    const msg1Ellipsized = "建议双线：你先修 8998 understand，我建议同步拆问伊吹点击→首屏链路。已核实 _understand 按 form ...";
    const msg2 = "你这边甚至都可以用AI浏览器，用EGO，或者说通过什么都行，EGO浏览器啊，去看看实际去访问就知道了";
    const mergedTranscript =
      "建议双线：你先修 8998 understand，我建议同步拆问伊吹点击→首屏链路。已核实 _understand 按 form in raw_key 且 _visible_artist 用当前权限；账本上线并验真实契约后再通知 t3ps/t1j5。你这边甚至都可以用AI浏览器，用EGO，或者说通过什么都行，EGO浏览器啊，去看看实际去访问就知道了";

    assert.ok(matchCoalescedOrEllipsizedSpan(mergedTranscript, msg1Ellipsized), "ellipsized preview must match merged transcript span");
    assert.ok(matchCoalescedOrEllipsizedSpan(mergedTranscript, msg2), "concatenated 2nd message must match merged transcript span");

    const rows = [
      { kind: "user" as const, id: "s3052", text: mergedTranscript, ts: 1_796_802_679_000, pos: "6760238", attachedLines: [], attachedCount: 0 },
    ];
    const sends = [
      { id: "out-1", text: msg1Ellipsized, attachedCount: 0, attachedNames: [], ts: 1_796_802_670_000, state: "sent" as const, baselinePos: 6755792 },
      { id: "out-2", text: msg2, attachedCount: 0, attachedNames: [], ts: 1_796_802_672_000, state: "sent" as const, baselinePos: 6755792 },
    ];

    const rec = reconcileOutgoingSends(sends, rows as any, "working", 1_796_802_692_000);
    assert.deepEqual(rec.unmatched, [], "Desktop reconcileOutgoingSends must leave ZERO duplicate bubbles");
    assert.deepEqual(rec.matchedIds.sort(), ["out-1", "out-2"]);

    // Render-layer interleave hard invariant also collapses both sends
    const interleaved = interleaveOptimisticSends(rows as any, sends, []);
    assert.equal(interleaved.filter((it) => it.kind === "outgoing").length, 0, "interleaveOptimisticSends must emit 0 duplicate bubbles");

    // Terminal-queued filter drops ellipsized preview once merged transcript arrives
    const survivingQueued = filterTerminalQueuedItems([msg1Ellipsized, msg2], [], [], [], rows as any);
    assert.deepEqual(survivingQueued, [], "filterTerminalQueuedItems must drop ellipsized & coalesced echoes");

    // Intentional consecutive duplicate prompts ("继续" x2) STILL preserve 2nd pending send
    const dupRows = [{ kind: "user" as const, id: "u1", text: "继续", ts: 1000, pos: "10", attachedLines: [], attachedCount: 0 }];
    const dupSends = [
      { id: "d1", text: "继续", attachedCount: 0, attachedNames: [], ts: 900, state: "sent" as const, baselinePos: 5 },
      { id: "d2", text: "继续", attachedCount: 0, attachedNames: [], ts: 950, state: "sent" as const, baselinePos: 5 },
    ];
    const dupRec = reconcileOutgoingSends(dupSends, dupRows as any, "working", 1100);
    assert.equal(dupRec.matchedIds.length, 1);
    assert.equal(dupRec.unmatched.length, 1, "intentional repeated '继续' x2 must preserve 2nd unconfirmed send");

    // Mobile parity
    assert.equal(matchMobilePendingMergedUserText(mergedTranscript, { text: msg1Ellipsized }), true);
    assert.equal(matchMobilePendingMergedUserText(mergedTranscript, { text: msg2 }), true);
    const mobRec = reconcileMobilePendingSends(
      [
        { id: "m1", agentKey: "k", text: msg1Ellipsized, ts: 1_796_802_670_000, state: "sent", baselinePos: 6755792 },
        { id: "m2", agentKey: "k", text: msg2, ts: 1_796_802_672_000, state: "sent", baselinePos: 6755792 },
      ],
      [{ type: "user", id: "s3052", text: mergedTranscript, ts: 1_796_802_679_000, pos: "6760238" }],
      { status: "working" },
      1_796_802_692_000,
    );
    assert.equal(mobRec.patches.length, 2, "Mobile reconcileMobilePendingSends must match both merged sends");
    assert.deepEqual(
      filterMobileTerminalQueuedItems([msg1Ellipsized], [], [], [{ type: "user", id: "s3052", text: mergedTranscript, ts: 1_796_802_679_000 }]),
      [],
    );
  });

  test("B-315-DEDUP-02: Codex leaked <citation_entries> and <rollout_ids> stripped in Desktop & Mobile prose while preserved inside fenced code blocks", () => {
    const raw =
      "结果已验证。\n<citation_entries> MEMORY.md:78-86|note=[internal] </citation_entries> <rollout_ids> 01a22cfc-4f98 </rollout_ids>\n```xml\n<citation_entries>keep-inside-code</citation_entries>\n```";
    const cleaned = stripInternalAssistantMetaTags(raw);
    assert.ok(!cleaned.includes("MEMORY.md:78-86"), "prose <citation_entries> must be stripped");
    assert.ok(!cleaned.includes("01a22cfc-4f98"), "prose <rollout_ids> must be stripped");
    assert.ok(cleaned.includes("<citation_entries>keep-inside-code</citation_entries>"), "code block must stay verbatim");

    const ev = { id: "a1", session: "s", ts: 1000, pos: "1", kind: "assistant_message" as const, text: raw };
    const deskRows = foldConvEvents([ev], "compact");
    const mobRows = foldMobileConv([ev], "compact");
    const deskAsst = deskRows.find((r: any) => r.kind === "assistant") as any;
    const mobAsst = mobRows.find((r: any) => r.type === "assistant") as any;
    assert.ok(deskAsst && !deskAsst.text.includes("MEMORY.md:78-86") && deskAsst.text.includes("keep-inside-code"));
    assert.ok(mobAsst && !mobAsst.text.includes("MEMORY.md:78-86") && mobAsst.text.includes("keep-inside-code"));
  });
});

// ============================================================================
// PILLAR 4: CODEX & MULTI-HARNESS MODEL INSPECTION + SESSION-ONLY SWITCHING
// ============================================================================

describe("B-315-MODELS-01..04: Codex & Multi-Harness Model Catalog, Footer Parsing & Picker Automation", () => {
  test("B-315-MODELS-01: Codex models_cache.json + model_catalog_json discovery, ultra/none levels, and accurate Codex/OpenCode footer parsing", async () => {
    clearModelsCacheForTest();
    const fakeHome = mkdtempSync(path.join(tmpdir(), "hp-codex-models-"));
    try {
      mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      const catalogPath = path.join(fakeHome, ".codex/custom-models.json");
      writeFileSync(
        path.join(fakeHome, ".codex/config.toml"),
        `model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\nmodel_catalog_json = "${catalogPath}"\n`,
      );
      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-astra",
              display_name: "GPT-6.2-Astra",
              supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "xhigh" }, { effort: "ultra" }],
            },
            {
              slug: "gpt-6.1-terra",
              display_name: "GPT-6.1 Terra",
              supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }, { effort: "ultra" }],
            },
          ],
        }),
      );

      const agent = {
        key: "local/hc:c1",
        deviceId: "local",
        source: "hc" as const,
        localId: "c1",
        harness: "codex",
        title: "Codex",
        status: "idle" as const,
        isShell: false,
        updatedAt: 1_700_000_000_000,
      };
      const res = await getAgentModels(agent, {
        homeDir: fakeHome,
        unifloReady: false,
        readTerminalTail: async () => "› Ask Codex to do anything\n  GPT-6.1 Terra xhigh · ~/work_file/herdr-pocket\n  ← for agents · ? for shortcuts",
      });
      assert.equal(res.currentModel, "gpt-6.1-terra", "Codex space-separated 'GPT-6.1 Terra' must NOT truncate to 'gpt-6.1'");
      assert.equal(res.currentThinking, "xhigh");
      assert.ok(res.thinkingLevels?.includes("ultra"), "Codex catalog must expose ultra effort level");

      // Prompt veto + ULTRA splash banner fallback via `Model changed to`
      const ultraParsed = parseTerminalModelAndThinking(
        "codex",
        "• Model changed to gpt-6.2-sol ultra\n» Ask Codex to do anything\n  U   L   T   R   A\n  ← for agents",
        res.models,
      );
      assert.deepEqual(ultraParsed, { currentModel: "gpt-6.2-sol", currentThinking: "ultra" });

      // Never treat bare `› Ask Codex to do anything` as a model ID
      const promptOnly = parseTerminalModelAndThinking("codex", "› Ask Codex to do anything\n  ← for agents", res.models);
      assert.equal(promptOnly.currentModel, undefined);

      // OpenCode footer parsing (`Build · Claude Opus 5.5 Acme`)
      const ocParsed = parseTerminalModelAndThinking("opencode", "┃  Build · Claude Opus 5.5 Acme\n  ~/proj:main", [
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", source: "catalog" },
      ]);
      assert.equal(ocParsed.currentModel, "claude-opus-5-5");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("B-315-MODELS-02: Codex two-step picker handles 'Select Reasoning Level for <Model>', space/hyphen aliases, scroll ↓, Extra high, More reasoning submenu, session-only 's' key, and Esc cleanup", async () => {
    const modelPage1 = [
      "  Select Model and Effort",
      "› 1. GPT-6.2-Sol              Fast model",
      "  2. GPT-6.2-Astra (current)  Capable model",
      "  3. GPT-6.1 Terra            Visual model",
      "↓",
      "  enter select · esc back",
    ].join("\n");
    const effortStep = [
      "  Select Reasoning Level for GPT-6.1 Terra",
      "› 1. Low (default)    Lighter",
      "  2. Medium           Balanced",
      "  3. High             Deep",
      "  4. Extra high       Extra deep",
      "  5. More reasoning…  Max and Ultra",
      "  enter default · s session · esc back",
    ].join("\n");
    const moreStep = [
      "  More reasoning",
      "› 1. Max     Maximum reasoning",
      "  2. Ultra   Ultra reasoning",
      "  enter default · s session · esc back",
    ].join("\n");

    assert.equal(pickerRows(effortStep, "effort").length, 5, "pickerRows must recognize 'Select Reasoning Level for <Model>'");

    // Step 1: select `gpt-6.1-terra` matching display label `GPT-6.1 Terra`
    let sel = 0;
    const keysLog: string[][] = [];
    await chooseVisible(
      "model",
      "gpt-6.1-terra",
      async () => {
        const lines = modelPage1.split("\n");
        for (let i = 1; i <= 3; i++) lines[i] = (i - 1 === sel ? "› " : "  ") + lines[i]!.replace(/^[›\s]+/, "");
        return lines.join("\n");
      },
      async (ks) => {
        keysLog.push(ks);
        for (const k of ks) {
          if (k === "down") sel += 1;
          if (k === "up") sel -= 1;
        }
      },
      { aliases: ["GPT-6.1 Terra"] },
    );
    assert.deepEqual(keysLog, [["down", "down"], ["enter"]]);

    // Step 2: select `ultra` via `More reasoning…` submenu and confirm with session-only `s`!
    let inMore = false;
    let effSel = 0;
    const effKeys: string[][] = [];
    await chooseVisible(
      "effort",
      "ultra",
      async () => {
        const base = (inMore ? moreStep : effortStep).split("\n");
        const count = inMore ? 2 : 5;
        for (let i = 1; i <= count; i++) base[i] = (i - 1 === effSel ? "› " : "  ") + base[i]!.replace(/^[›\s]+/, "");
        return base.join("\n");
      },
      async (ks) => {
        effKeys.push(ks);
        for (const k of ks) {
          if (k === "down") effSel += 1;
          else if (k === "up") effSel -= 1;
          else if (k === "enter" && !inMore && effSel === 4) {
            inMore = true;
            effSel = 0;
          }
        }
      },
      { preferSessionKey: true },
    );
    assert.deepEqual(effKeys, [["down", "down", "down", "down"], ["enter"], ["down"], ["s"]], "must step into More reasoning and press session-only 's'");

    // OpenCode searchable `/models` picker
    let typedFilter = "";
    const ocKeys: string[][] = [];
    await chooseOpenCodeModel(
      "provider/deepseek-v4.1-flash",
      async () =>
        typedFilter === "deepseek-v4.1-flash"
          ? "Select model\ndeepseek-v4.1-flash\nConnect provider ctrl+a  Favorite ctrl+f"
          : "Select model\nbeam-free\ncodex-auto-review\nConnect provider ctrl+a  Favorite ctrl+f",
      async (t) => {
        typedFilter = t;
      },
      async (ks) => {
        ocKeys.push(ks);
      },
    );
    assert.equal(typedFilter, "deepseek-v4.1-flash");
    assert.deepEqual(ocKeys, [["enter"]]);
  });

  test("B-315-MODELS-03: setAgentModelAndThinking dispatches cleanly across Claude, Antigravity, OMP, Gemini, and OpenCode", async () => {
    const sentByHarness: Record<string, string[]> = {};
    const makeTransport = (h: string, screenFn?: () => string) => ({
      hc: {
        send: async (_a: string, text: string) => {
          (sentByHarness[h] ??= []).push(text);
        },
        input: async () => {},
        keys: async () => {},
        snapshotText: async () => (screenFn ? screenFn() : ""),
      },
    });
    const base = {
      key: "d/hc:t1",
      deviceId: "d",
      source: "hc" as const,
      localId: "t1",
      title: "T",
      status: "idle" as const,
      isShell: false,
      updatedAt: 1,
    };

    await setAgentModelAndThinking({ ...base, harness: "claude-code" }, { modelId: "opus", thinkingLevel: "xhigh" }, makeTransport("claude"));
    assert.deepEqual(sentByHarness.claude, ["/model opus", "/effort xhigh"]);

    await setAgentModelAndThinking(
      { ...base, harness: "antigravity", model: "gemini-4-neon-xhigh" },
      { thinkingLevel: "high" },
      { ...makeTransport("agy"), agyCatalog: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", source: "catalog" }] },
    );
    assert.deepEqual(sentByHarness.agy, ["/model gemini-4-neon-high", "/effort high"]);

    await setAgentModelAndThinking({ ...base, harness: "omp" }, { modelId: "magpie/gpt-6.2-astra", thinkingLevel: "max" }, makeTransport("omp"));
    assert.deepEqual(sentByHarness.omp, ["/switch magpie/gpt-6.2-astra:max"]);

    await setAgentModelAndThinking({ ...base, harness: "gemini", model: "gemini-3.8-flash-low" }, { thinkingLevel: "high" }, makeTransport("gemini"));
    assert.deepEqual(sentByHarness.gemini, ["/model set gemini-3.8-flash-high"]);
  });
});

// ============================================================================
// PILLAR 5: LIVE TODO SYNC ACROSS ANTIGRAVITY STRINGIFIED update_steps, HOSTD, DESKTOP & MOBILE
// ============================================================================

describe("B-315-TODO-01: Real-time Todo Synchronization Across Antigravity, hostd, Desktop & Mobile", () => {
  test("B-315-TODO-01: JSON-stringified Antigravity update_steps syncs across Desktop, hostd & Mobile; shallowEqualAgent detects in-place item edits; session.events & readTodos(300) backfill todos", async () => {
    const rawStepsV1 = JSON.stringify([
      { status: "done", title: "Run v0.3.15 regression suite" },
      { status: "in_progress", title: "Verify UI in macOS WKWebView" },
      { status: "pending", title: "Run full safety gates and builds" },
      { status: "pending", title: "Release v0.3.15" },
      { status: "skipped", title: "Optional smoke" },
    ]);
    const rawStepsV2 = JSON.stringify([
      { status: "done", title: "Run v0.3.15 regression suite" },
      { status: "done", title: "Verify UI in macOS WKWebView" },
      { status: "in_progress", title: "Run full safety gates and builds" },
      { status: "pending", title: "Release v0.3.15" },
      { status: "failed", title: "Optional smoke" },
    ]);
    const ev1 = {
      id: "s4204:c0",
      session: "antigravity:sync-test",
      ts: 1_796_804_861_000,
      pos: "9478478",
      kind: "tool_call" as const,
      call_id: "s4204:0",
      name: "update_steps",
      input: { steps: rawStepsV1 },
    };
    const ev2 = {
      id: "s4238:c0",
      session: "antigravity:sync-test",
      ts: 1_796_805_139_000,
      pos: "9530408",
      kind: "tool_call" as const,
      call_id: "s4238:0",
      name: "update_steps",
      input: { steps: rawStepsV2 },
    };

    // 1. Desktop client fallback MUST parse JSON-stringified `steps` (previously returned null!)
    const deskTodo = extractClientFallbackTodoList([ev1, ev2], "antigravity");
    assert.ok(deskTodo, "extractClientFallbackTodoList must parse real Antigravity JSON-stringified update_steps");
    assert.equal(deskTodo.summary.completed, 2);
    assert.equal(deskTodo.summary.inProgress, 1);
    assert.equal(deskTodo.summary.total, 5);
    assert.equal(deskTodo.items[4]?.status, "cancelled", "failed/skipped steps map to cancelled");

    // 2. Hostd TodoProjection MUST parse single & double-encoded JSON steps and map skipped/failed -> cancelled
    const proj = new TodoProjection("antigravity:sync-test", "antigravity");
    assert.equal(proj.observe(ev1), true);
    assert.equal(proj.list?.summary.completed, 1);
    assert.equal(proj.list?.items[4]?.status, "cancelled");
    assert.equal(
      proj.observe({ ...ev2, input: { steps: JSON.stringify(rawStepsV2) } }),
      true,
      "double-encoded JSON string steps must also parse cleanly",
    );
    assert.equal(proj.list?.summary.completed, 2);
    assert.equal(proj.list?.items[4]?.status, "cancelled");

    // 3. Mobile extractMobileTodoEntries MUST read `steps` and `plan` (not only `todos`)
    const mobEntries = extractMobileTodoEntries({ steps: rawStepsV2 });
    assert.equal(mobEntries.length, 5);
    assert.equal(mobEntries.filter((e: any) => e.done).length, 2);
    assert.equal(mobEntries.find((e: any) => e.active)?.text, "Run full safety gates and builds");
    const codexEntries = extractMobileTodoEntries({ plan: [{ step: "Patch relay", status: "in_progress" }] });
    assert.deepEqual(codexEntries, [{ text: "Patch relay", done: false, active: true }]);

    // 4. shallowEqualAgent MUST detect in-place item title/status changes even with identical summary counts & updatedAt
    const baseAgent = {
      key: "local/hc:sync1",
      deviceId: "local",
      source: "hc" as const,
      localId: "sync1",
      harness: "antigravity",
      title: "Sync",
      status: "working" as const,
      isShell: false,
      updatedAt: 1_796_805_139_000,
      runtimeRevision: 1,
      runtime: { processes: [], todoList: deskTodo },
    };
    const renamedTodo = {
      ...deskTodo,
      items: deskTodo.items.map((it: any, i: number) => (i === 2 ? { ...it, content: "Renamed live step" } : it)),
    };
    assert.equal(
      shallowEqualAgent(baseAgent, { ...baseAgent, runtime: { processes: [], todoList: renamedTodo } }),
      false,
      "in-place step title/status edit with identical counts must NOT be swallowed by shallowEqualAgent",
    );

    // 5. ChatRuntimePinBar subscribes to clientFallbackTodoStore so top & bottom stay synced even if agent.runtime lags
    resetFloatingDockForTest();
    const staleTodo = extractClientFallbackTodoList([ev1], "antigravity")!;
    publishClientFallbackTodoList(baseAgent.key, deskTodo);
    const pinHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, {
        agent: { ...baseAgent, runtime: { processes: [], todoList: staleTodo } },
        defaultExpanded: false,
      }),
    );
    assert.ok(pinHtml.includes("2/5"), "ChatRuntimePinBar must reflect fresher clientFallbackTodoStore (2/5), not stale 1/5");
    assert.ok(pinHtml.includes("Run full safety gates and builds"), "ChatRuntimePinBar must show synced active step headline");
    resetFloatingDockForTest();

    // 6. Hostd readTodos fetches 300 events (not 80) and session.events seeds this.todos + runtimeDemand
    const requestedLimits: number[] = [];
    let publishCount = 0;
    const host = new Host({
      config: { deviceId: "dev-todo", name: "Mac", server: "http://127.0.0.1:1", token: "t" },
    }) as any;
    host.sources = ["hc", "uniflo"];
    host.send = () => {};
    host.publish = () => {
      publishCount += 1;
    };
    host.agents = [{ ...baseAgent, sessionKey: "antigravity:sync-test" }];
    host.sessionOf = async () => "antigravity:sync-test";
    host.uniflo = {
      events: async (_k: string, limit?: number) => {
        requestedLimits.push(limit ?? -1);
        return { events: [ev1, ev2], more: false, nextBefore: null };
      },
      sessionSourcePath: async () => undefined,
    };
    await host.handlers["session.events"]({ agent: baseAgent.key, limit: 200 }, "test-client");
    assert.equal(host.todos.get("antigravity:sync-test")?.list?.summary.completed, 2, "session.events must seed hostd TodoProjection");
    assert.equal(host.runtimeDemand.size, 1, "session.events must register runtimeDemand");
    assert.ok(publishCount >= 1, "session.events seeding new todos must schedule host publish");

    host.todos.clear();
    await host.readTodos(host.agents[0]);
    assert.ok(requestedLimits.includes(300), `readTodos must request 300-event window, saw limits=${JSON.stringify(requestedLimits)}`);
    assert.equal(host.todos.get("antigravity:sync-test")?.list?.summary.completed, 2);
  });
});
