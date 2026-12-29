import { spawn } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserCursorOverlay } from "@herdr-pocket/protocol";
import { resolveEgoBrowserBin } from "./egoSpace.ts";

export interface EgoPageTarget {
  serverName?: string;
  spaceId: number;
  taskId: string;
  pageLabel?: string;
}
interface PageFrame {
  data: string;
  width: number;
  height: number;
  cursor?: BrowserCursorOverlay;
}
export interface EgoPageReader {
  readonly closed?: boolean;
  read(quality: number): Promise<PageFrame | null>;
  stop(): void;
}

// Ego buffers both CLI output streams until exit. A private pipe lets each viewer request
// the next frame without starting a new process or capturing unobserved frames.
const FRAME_LIMIT = 8 * 1024 * 1024;
const READ_TIMEOUT_MS = 4500;
const IDLE_TIMEOUT_MS = 5000;

/** Bounded TTL (ms) for caching positive agent-ownership `listTaskSpaces()` checks between frames (re-checked immediately on connect, TTL expiry, navigation, or CDP error). */
export const EGO_PAGE_VALID_RECHECK_INTERVAL_MS = 2_000;
/** Bounded TTL (ms) for caching active agent tab resolution (`task.tabs()`) between frames (re-checked immediately on TTL expiry, navigation, or CDP error). */
export const EGO_PAGE_TABS_RECHECK_INTERVAL_MS = 1_200;
/** Fast initial JPEG quality used when pre-warming frame #1 on connect so first pixel paints in <300ms. */
export const EGO_PAGE_FIRST_FRAME_QUALITY = 58;
/** Freshness window (ms) during which a pre-pushed warm frame satisfies the first `read()` with zero extra roundtrip. */
export const EGO_PAGE_PREWARM_FRESH_MS = 1_500;

export interface OpenEgoPageOptions {
  /** Immediately request a fast warm first frame as soon as the pipe connects (even before `read()` is called). Default `true`. */
  prewarm?: boolean;
  /** Override bounded ownership recheck TTL (ms); defaults to `EGO_PAGE_VALID_RECHECK_INTERVAL_MS`. */
  validRecheckMs?: number;
  /** Override bounded tab resolution recheck TTL (ms); defaults to `EGO_PAGE_TABS_RECHECK_INTERVAL_MS`. */
  tabsRecheckMs?: number;
  /** Optional custom binary path (used by hermetic tests; defaults to `resolveEgoBrowserBin()`). */
  bin?: string;
  /** Optional custom argv builder (used by hermetic tests). */
  buildArgs?: (script: string, target: EgoPageTarget) => string[];
}

export const EGO_PAGE_CAPTURE_SCRIPT = `
const net = await import('node:net');
const link = net.connect(pipe);
const lines = (await import('node:readline')).createInterface({input:link})[Symbol.asyncIterator]();
const valid = async () => (await listTaskSpaces()).some(s => s.id === target.spaceId &&
  s.taskId === target.taskId && s.ownership === 'agent' && s.createdBy === 'agent');
if (!await valid()) throw Error('task unavailable');
let lastValidAt = Date.now();
const ensureValid = async (force = false) => {
  const now = Date.now();
  if (!force && now - lastValidAt < validRecheckMs) return true;
  const ok = await valid();
  if (!ok) { lastValidAt = 0; return false; }
  lastValidAt = Date.now();
  return true;
};
const task = await taskSpace(target.spaceId);
let cachedTabLabel = null;
let lastTabsAt = 0;
let lastHref = null;
const resolveTabLabel = async (force = false) => {
  const now = Date.now();
  if (!force && cachedTabLabel && now - lastTabsAt < tabsRecheckMs) return cachedTabLabel;
  const tabs = (await task.tabs()).filter(t => t.label && t.openedBy === 'agent' &&
    (target.pageLabel ? t.label === target.pageLabel : t.active));
  if (tabs.length !== 1) { cachedTabLabel = null; lastTabsAt = 0; return null; }
  cachedTabLabel = tabs[0].label;
  lastTabsAt = Date.now();
  return cachedTabLabel;
};
let current, contextId;
const evaluate = async expression => (await current.cdp('Runtime.evaluate', {contextId, expression, returnByValue:true})).result.value;
const release = async () => { if (current && contextId) await evaluate('globalThis.dispose?.()').catch(()=>{}); };
const invalidateCaches = () => { lastValidAt = 0; lastTabsAt = 0; cachedTabLabel = null; contextId = undefined; };
const captureFrameOnce = async (q, forceRefresh) => {
  if (!await ensureValid(forceRefresh)) return null;
  const tabLabel = await resolveTabLabel(forceRefresh);
  if (!tabLabel) return null;
  const page = task.page(tabLabel);
  if (current?.label !== page.label) { await release(); current = page; contextId = undefined; lastHref = null; }
  if (!contextId) {
    const {frameTree} = await page.cdp('Page.getFrameTree');
    const world = await page.cdp('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName});
    contextId = world.executionContextId;
    await evaluate('('+watch+')('+watchLifetime+')');
  }
  const [shot, view] = await Promise.all([
    page.cdp('Page.captureScreenshot',{format:'jpeg',quality:q,optimizeForSpeed:true}),
    evaluate('globalThis.observe?.()')
  ]);
  if (!view || !shot?.data) throw Error('empty capture');
  if (typeof view[3] === 'string' && lastHref !== null && view[3] !== lastHref) {
    lastValidAt = 0;
    lastTabsAt = 0;
  }
  if (typeof view[3] === 'string') lastHref = view[3];
  if (!await ensureValid(false)) return null;
  return {data:shot.data,width:view[0],height:view[1],cursor:view[2]};
};
try {
  for await (const line of lines) {
    const q = Math.max(40, Math.min(92, Math.round(Number(line) || 58)));
    let frame = null;
    try {
      frame = await captureFrameOnce(q, false);
    } catch {
      await release();
      invalidateCaches();
      try {
        frame = await captureFrameOnce(q, true);
      } catch {
        frame = null;
      }
    }
    if (!frame) break;
    link.write(JSON.stringify(frame)+'\\n');
  }
} finally { await release(); link.destroy(); }
`;

// Observe trusted pointer coordinates only. No DOM changes, input forwarding, key or text capture.
export const EGO_PAGE_WATCH_SCRIPT = `(lifetime) => {
  let expiry;
  const record = e => {
    if (!e.isTrusted) return;
    globalThis.pointer = {x:e.clientX,y:e.clientY,viewportW:innerWidth,viewportH:innerHeight,
      op:e.type === 'pointermove' ? 'move' : 'click',at:Date.now()};
  };
  const events = ['pointermove','pointerdown','click'];
  for(const event of events) addEventListener(event,record,{capture:true,passive:true});
  globalThis.observe = () => {
    clearTimeout(expiry);
    expiry = setTimeout(globalThis.dispose, lifetime);
    return [innerWidth, innerHeight, globalThis.pointer, typeof location === 'object' ? String(location.href || '') : ''];
  };
  globalThis.dispose = () => {
    clearTimeout(expiry);
    delete globalThis.observe;
    for(const event of events) removeEventListener(event,record,true);
    delete globalThis.pointer;
    delete globalThis.dispose;
  };
  globalThis.observe();
}`;

export function openEgoPage(target: EgoPageTarget, opts?: OpenEgoPageOptions): EgoPageReader {
  const bin = opts?.bin ?? resolveEgoBrowserBin();
  if (!bin || !target.taskId || !Number.isSafeInteger(target.spaceId) || target.spaceId <= 0)
    throw Error("No managed page");
  const validRecheckMs =
    typeof opts?.validRecheckMs === "number" && Number.isFinite(opts.validRecheckMs) && opts.validRecheckMs >= 0
      ? Math.round(opts.validRecheckMs)
      : EGO_PAGE_VALID_RECHECK_INTERVAL_MS;
  const tabsRecheckMs =
    typeof opts?.tabsRecheckMs === "number" && Number.isFinite(opts.tabsRecheckMs) && opts.tabsRecheckMs >= 0
      ? Math.round(opts.tabsRecheckMs)
      : EGO_PAGE_TABS_RECHECK_INTERVAL_MS;
  const enablePrewarm = opts?.prewarm !== false;
  const dir =
    process.platform === "win32" ? null : mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "hrp-"));
  const pipe = dir ? join(dir, "frames") : `\\\\.\\pipe\\hrp-${randomUUID()}`;
  let socket: Socket | undefined;
  let proc: ReturnType<typeof spawn> | undefined;
  let pending: ((f: PageFrame | null) => void) | undefined;
  let prewarmInFlight = false;
  let prewarmedFrame: { frame: PageFrame; at: number } | null = null;
  let deliveredFrames = 0;
  let quality = EGO_PAGE_FIRST_FRAME_QUALITY;
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    prewarmInFlight = false;
    prewarmedFrame = null;
    pending?.(null);
    pending = undefined;
    socket?.destroy();
    server.close(() => {
      if (dir) {
        try {
          rmdirSync(dir);
        } catch {
          /* already removed */
        }
      }
    });
    // A normal pipe EOF lets the isolated world release its listeners before process exit.
    const child = proc;
    if (child && child.exitCode === null && !child.signalCode) {
      const fallback = setTimeout(() => child.kill(), READ_TIMEOUT_MS);
      fallback.unref();
      child.once("exit", () => clearTimeout(fallback));
    }
  }
  const server = createServer((conn) => {
    if (closed || socket) {
      conn.destroy();
      return;
    }
    socket = conn;
    let buf = "";
    conn.setEncoding("utf8");
    conn
      .on("error", stop)
      .on("close", stop)
      .on("data", (chunk) => {
        buf += chunk;
        if ((!pending && !prewarmInFlight) || buf.length > FRAME_LIMIT) return stop();
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const rawLine = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          let frame: PageFrame;
          try {
            frame = JSON.parse(rawLine);
          } catch {
            return stop();
          }
          if (
            !frame ||
            typeof frame.data !== "string" ||
            !frame.data.startsWith("/9j/") ||
            !Number.isSafeInteger(frame.width) ||
            !Number.isSafeInteger(frame.height) ||
            frame.width <= 0 ||
            frame.height <= 0
          )
            return stop();
          clearTimeout(timer);
          timer = setTimeout(stop, IDLE_TIMEOUT_MS);
          timer.unref();
          prewarmInFlight = false;
          deliveredFrames += 1;
          if (pending) {
            const resolvePending = pending;
            pending = undefined;
            resolvePending(frame);
          } else {
            prewarmedFrame = { frame, at: Date.now() };
          }
        }
      });
    if (pending) {
      const firstQ =
        deliveredFrames === 0 && enablePrewarm ? Math.min(quality, EGO_PAGE_FIRST_FRAME_QUALITY) : quality;
      conn.write(`${firstQ}\n`);
    } else if (enablePrewarm) {
      prewarmInFlight = true;
      clearTimeout(timer);
      timer = setTimeout(stop, READ_TIMEOUT_MS);
      timer.unref();
      conn.write(`${EGO_PAGE_FIRST_FRAME_QUALITY}\n`);
    }
  });
  server.on("error", stop).listen(pipe, () => {
    if (closed) return;
    const config = JSON.stringify({
      target,
      pipe,
      watch: EGO_PAGE_WATCH_SCRIPT,
      watchLifetime: IDLE_TIMEOUT_MS + READ_TIMEOUT_MS,
      worldName: `Pocket-${randomUUID()}`,
      validRecheckMs,
      tabsRecheckMs,
    });
    const script = `const {target,pipe,watch,watchLifetime,worldName,validRecheckMs,tabsRecheckMs}=${config};\n${EGO_PAGE_CAPTURE_SCRIPT}`;
    const args = opts?.buildArgs
      ? opts.buildArgs(script, target)
      : [...(target.serverName ? [`--ego-server-name=${target.serverName}`] : []), "nodejs", "-e", script];
    proc = spawn(bin, args, { stdio: "ignore", windowsHide: true });
    proc.once("error", stop).once("exit", stop);
  });
  return {
    stop,
    get closed() {
      return closed;
    },
    read(q) {
      if (closed || pending) return Promise.resolve(null);
      if (prewarmedFrame && Date.now() - prewarmedFrame.at <= EGO_PAGE_PREWARM_FRESH_MS) {
        const cached = prewarmedFrame.frame;
        prewarmedFrame = null;
        return Promise.resolve(cached);
      }
      prewarmedFrame = null;
      quality = Math.max(40, Math.min(92, Math.round(q)));
      clearTimeout(timer);
      timer = setTimeout(stop, READ_TIMEOUT_MS);
      return new Promise((resolve) => {
        pending = resolve;
        if (!prewarmInFlight) socket?.write(`${quality}\n`);
      });
    },
  };
}
