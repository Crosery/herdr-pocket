/**
 * Shared Headless Chromium CDP launcher, static demo asset server, and pure
 * Chrome Trace JSON analyzer for the Atmamis Product Scorecard.
 *
 * Uses Node.js built-ins only (`WebSocket`, `http`, `child_process`) and ensures
 * every server socket, timer, and browser child handle is cleaned up/unref'd so
 * the CLI exits immediately upon completion.
 */
import { spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, extname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { round2 } from "./rubric.mjs";

export const LOOPBACK = "127.0.0.1";
export const STEP_TIMEOUT_MS = 15_000; // Bound individual CDP calls and DOM readiness checks.
export const BROWSER_LAUNCH_TIMEOUT_MS = 30_000; // Cold headless Chromium startup budget.
export const POLL_MS = 40; // Polling interval for readiness checks.
export const TRACE_LONG_TASK_THRESHOLD_US = 50_000; // 50ms Long Task / TBT RAIL threshold.
export const BYTES_PER_MB = 1024 * 1024;

export const UX_VIEWPORTS = Object.freeze([
  Object.freeze({ label: "wide", width: 1440, height: 900 }),
  Object.freeze({ label: "narrow", width: 960, height: 720 }),
]);

export const UX_THEMES = Object.freeze(["light", "dark"]);

export const REQUIRED_THEME_TOKENS = Object.freeze([
  "--page",
  "--surface",
  "--surface-2",
  "--divider",
  "--line-pink",
  "--ink",
  "--muted",
  "--faint",
  "--primary",
  "--accent-soft",
  "--accent-text",
  "--ring-focus",
]);

const TRACE_INTERESTING_EVENTS = new Set([
  "EvaluateScript",
  "FunctionCall",
  "Layout",
  "UpdateLayoutTree",
  "Paint",
  "CompositeLayers",
  "EventDispatch",
  "MajorGC",
  "MinorGC",
  "v8.compile",
  "FireAnimationFrame",
  "TimerFire",
  "ParseHTML",
  "ParseAuthorStyleSheet",
  "RecalculateStyles",
  "Commit",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".wasm": "application/wasm",
};

/**
 * Resolves an installed Chrome/Chromium binary via explicit path, env, or standard OS locations.
 */
export function resolveChromeBinary(explicit) {
  const envPath = process.env.CHROME_PATH || process.env.CHROMIUM_PATH || "";
  const candidates = explicit
    ? [explicit]
    : [
        ...(envPath ? [envPath] : []),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map((base) => join(base, "Google/Chrome/Application/chrome.exe")),
        ...(process.env.PATH ?? "")
          .split(delimiter)
          .flatMap((dir) =>
            ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome.exe"].map(
              (bin) => join(dir, bin),
            ),
          ),
      ];
  const found = candidates.find((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
  return found ? resolve(found) : null;
}

/**
 * Computes a deterministic percentile (0..100) from numeric samples.
 */
export function percentile(values, p) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  if (nums.length === 1) return round2(nums[0]);
  const rank = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return round2(nums[rank]);
}

/**
 * Scrubs loopback host/ports and local machine home paths from trace URLs/script names.
 */
export function sanitizeTraceUrl(raw) {
  if (typeof raw !== "string" || !raw) return "";
  try {
    const u = new URL(raw);
    return u.pathname.replace(/^\/+/, "") || u.protocol;
  } catch {
    return raw.replace(/^(?:file:\/\/)?(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\]+[/\\]/i, "");
  }
}

/**
 * Pure Chrome Trace JSON analyzer.
 * Computes Long Task count (>50ms), Total Blocking Time (TBT), and Top 5 slow
 * attributed events from Chrome Tracing `traceEvents`.
 */
export function analyzeChromeTraceEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const complete = list.filter(
    (ev) => ev && ev.ph === "X" && typeof ev.dur === "number" && Number.isFinite(ev.dur) && ev.dur > 0,
  );

  const runTasks = complete.filter((ev) => ev.name === "RunTask");
  const longTaskPool = runTasks.length > 0 ? runTasks : complete;
  let longTaskCount = 0;
  let tbtUs = 0;
  let maxTaskUs = 0;

  for (const ev of longTaskPool) {
    if (ev.dur > maxTaskUs) maxTaskUs = ev.dur;
    if (ev.dur >= TRACE_LONG_TASK_THRESHOLD_US) {
      longTaskCount += 1;
      tbtUs += ev.dur - TRACE_LONG_TASK_THRESHOLD_US;
    }
  }

  const actionable = complete.filter((ev) => TRACE_INTERESTING_EVENTS.has(ev.name));
  const attributionPool = actionable.length > 0 ? actionable : longTaskPool;
  const topSlowEvents = attributionPool
    .map((ev) => {
      const data = ev.args?.data ?? ev.args ?? {};
      const url = sanitizeTraceUrl(data.url || data.scriptName || data.styleSheetUrl || "");
      const fnName = typeof data.functionName === "string" && data.functionName ? data.functionName : "";
      const evtType = typeof data.type === "string" && data.type ? data.type : "";
      const detailParts = [fnName, evtType, url].filter(Boolean);
      return {
        name: String(ev.name || "unknown"),
        category: String(ev.cat || ""),
        durationMs: round2(ev.dur / 1000),
        detail: detailParts.join(" · ") || "main-thread",
      };
    })
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);

  return {
    totalEvents: list.length,
    completeEvents: complete.length,
    runTaskCount: runTasks.length,
    longTaskCount,
    tbtMs: round2(tbtUs / 1000),
    maxTaskMs: round2(maxTaskUs / 1000),
    topSlowEvents,
  };
}

export function detectDemoServerUrl(distDir) {
  const indexPath = join(distDir, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`Missing ${indexPath}. Build first: pnpm --dir apps/desktop build`);
  }
  const index = readFileSync(indexPath, "utf8");
  const scripts = [...index.matchAll(/<script\b[^>]*\bsrc=["']\/?(assets\/[\w.-]+\.js)["']/g)];
  for (const [, rel] of scripts) {
    const js = readFileSync(join(distDir, rel), "utf8");
    const found = ["demo://pocket", "demo://local"].find((url) => js.includes(url));
    if (found) return found;
  }
  throw new Error("No demo session transport marker found in compiled desktop bundle.");
}

export async function serveDistStatic(distDir) {
  const root = realpathSync(distDir);
  const server = createServer((req, res) => {
    try {
      const addr = server.address();
      if (req.method !== "GET" || req.headers.host !== `${LOOPBACK}:${addr.port}`) {
        res.writeHead(403, { Connection: "close" }).end();
        return;
      }
      const pathname = decodeURIComponent(new URL(req.url, `http://${LOOPBACK}`).pathname);
      const target = realpathSync(join(root, pathname === "/" ? "index.html" : pathname));
      if (!target.startsWith(root + sep) || !statSync(target).isFile()) {
        res.writeHead(404, { Connection: "close" }).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": MIME[extname(target)] ?? "application/octet-stream",
        Connection: "close",
        "Content-Security-Policy": "connect-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:",
      });
      createReadStream(target).on("error", () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(404, { Connection: "close" }).end();
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, LOOPBACK, ok));
  return server;
}

export async function waitUntil(label, probe, timeoutMs = STEP_TIMEOUT_MS) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function withIsolatedChrome(chromePath, fn) {
  const profileDir = mkdtempSync(join(tmpdir(), "atmamis-scorecard-chrome-"));
  const browser = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let launchError = null;
  browser.once("error", (err) => {
    launchError = err;
  });

  const listeners = new Set();
  let ws;
  try {
    const wsUrl = await waitUntil(
      "isolated Chrome DevTools endpoint",
      async () => {
        if (launchError) throw launchError;
        if (browser.exitCode !== null || browser.signalCode) {
          throw new Error(`Chrome exited prematurely (${browser.exitCode ?? browser.signalCode})`);
        }
        const portFile = join(profileDir, "DevToolsActivePort");
        if (!existsSync(portFile)) return null;
        const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
        if (!port) return null;
        const pages = await fetch(`http://${LOOPBACK}:${port}/json/list`, {
          signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
        }).then((r) => r.json());
        return pages.find((p) => p.type === "page")?.webSocketDebuggerUrl ?? null;
      },
      BROWSER_LAUNCH_TIMEOUT_MS,
    );

    ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const rejectAll = (reason) => {
      for (const req of pending.values()) req.reject(new Error(reason));
      pending.clear();
    };
    ws.onclose = () => rejectAll("Chrome CDP socket closed");
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id) {
        for (const listener of listeners) listener(msg.method, msg.params);
        return;
      }
      const req = pending.get(msg.id);
      if (!req) return;
      pending.delete(msg.id);
      if (msg.error) req.reject(new Error(msg.error.message));
      else req.resolve(msg.result);
    };
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        ws.close();
        fail(new Error("Chrome CDP WebSocket open timeout"));
      }, STEP_TIMEOUT_MS);
      ws.onopen = () => {
        clearTimeout(timer);
        ok();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        fail(new Error("Chrome CDP WebSocket error"));
      };
    });

    const send = (method, params = {}) =>
      new Promise((ok, fail) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          fail(new Error(`CDP timeout: ${method}`));
        }, STEP_TIMEOUT_MS);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            ok(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            fail(err);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const onEvent = (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    };

    return await fn({ send, onEvent });
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore close errors
    }
    if (browser.exitCode === null && !browser.signalCode) {
      const exitDone = new Promise((ok) => browser.once("exit", ok));
      browser.kill("SIGTERM");
      await Promise.race([exitDone, delay(300, undefined, { ref: false })]);
      if (browser.exitCode === null && !browser.signalCode) {
        browser.kill("SIGKILL");
        await Promise.race([exitDone, delay(200, undefined, { ref: false })]);
      }
    }
    browser.unref?.();
    rmSync(profileDir, { recursive: true, force: true });
  }
}

export function demoBootstrapScript(demoServer, theme) {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(
    "herdr-pocket-client-session-v1",
    JSON.stringify({
      server: demoServer,
      lastServer: demoServer,
      deviceName: "Scorecard QA",
      deviceId: "scorecard-viewer",
      token: "demo",
    }),
  );
  localStorage.setItem(
    "herdr-pocket-client-prefs-v1",
    JSON.stringify({
      theme,
      onboarding: "done",
      tutorialStatus: 2,
      h5LayoutMode: "desktop",
    }),
  );
}

export async function evalValue(send, expression) {
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text ?? "Runtime.evaluate error");
  }
  return result.value;
}

export async function settleFrames(send) {
  await evalValue(
    send,
    `(async () => {
      const raf = () => new Promise((r) => requestAnimationFrame(r));
      await document.fonts.ready;
      await raf();
      await raf();
    })()`,
  );
}

export async function clickVisibleSelector(send, selector) {
  const pt = await evalValue(
    send,
    `(() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const el = els.find((node) => {
        if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        const r = node.getBoundingClientRect();
        return r.width > 2 && r.height > 2 && !node.matches(':disabled,[aria-disabled="true"]');
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  if (!pt) return false;
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  return true;
}

export async function pressEscape(send) {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
}

export async function readPerformanceCounters(send) {
  const { metrics } = await send("Performance.getMetrics");
  const byName = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedMB: round2((byName.JSHeapUsedSize ?? 0) / BYTES_PER_MB),
    jsHeapTotalMB: round2((byName.JSHeapTotalSize ?? 0) / BYTES_PER_MB),
    domNodes: Math.round(byName.Nodes ?? 0),
    jsEventListeners: Math.round(byName.JSEventListeners ?? 0),
  };
}
