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
const captureScript = `
const net = await import('node:net');
const link = net.connect(pipe);
const lines = (await import('node:readline')).createInterface({input:link})[Symbol.asyncIterator]();
const valid = async () => (await listTaskSpaces()).some(s => s.id === target.spaceId &&
  s.taskId === target.taskId && s.ownership === 'agent' && s.createdBy === 'agent');
if (!await valid()) throw Error('task unavailable');
const task = await taskSpace(target.spaceId);
let current, contextId;
const evaluate = async expression => (await current.cdp('Runtime.evaluate', {contextId, expression, returnByValue:true})).result.value;
const release = async () => { if (current && contextId) await evaluate('globalThis.dispose?.()').catch(()=>{}); };
try {
  for await (const line of lines) {
    if (!await valid()) break;
    const tabs = (await task.tabs()).filter(t => t.label && t.openedBy === 'agent' &&
      (target.pageLabel ? t.label === target.pageLabel : t.active));
    if (tabs.length !== 1) break;
    const page = task.page(tabs[0].label);
    if (current?.label !== page.label) { await release(); current = page; contextId = undefined; }
    if (!contextId) {
      const {frameTree} = await page.cdp('Page.getFrameTree');
      const world = await page.cdp('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName});
      contextId = world.executionContextId;
      await evaluate('('+watch+')('+watchLifetime+')');
    }
    const [shot, view] = await Promise.all([
      page.cdp('Page.captureScreenshot',{format:'jpeg',quality:Number(line),optimizeForSpeed:true}),
      evaluate('globalThis.observe?.()')
    ]);
    if (!view || !await valid()) break;
    link.write(JSON.stringify({data:shot.data,width:view[0],height:view[1],cursor:view[2]})+'\\n');
  }
} finally { await release(); link.destroy(); }
`;

// Observe trusted pointer coordinates only. No DOM changes, input forwarding, key or text capture.
const watch = `(lifetime) => {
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
    return [innerWidth, innerHeight, globalThis.pointer];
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

export function openEgoPage(target: EgoPageTarget): EgoPageReader {
  const bin = resolveEgoBrowserBin();
  if (!bin || !target.taskId || !Number.isSafeInteger(target.spaceId) || target.spaceId <= 0)
    throw Error("No managed page");
  const dir =
    process.platform === "win32" ? null : mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "hrp-"));
  const pipe = dir ? join(dir, "frames") : `\\\\.\\pipe\\hrp-${randomUUID()}`;
  let socket: Socket | undefined;
  let proc: ReturnType<typeof spawn> | undefined;
  let pending: ((f: PageFrame | null) => void) | undefined;
  let quality = 70;
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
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
        if (!pending || buf.length > FRAME_LIMIT) return stop();
        if (!buf.endsWith("\n")) return;
        let frame: PageFrame;
        try {
          frame = JSON.parse(buf);
        } catch {
          return stop();
        }
        buf = "";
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
        pending(frame);
        pending = undefined;
      });
    if (pending) conn.write(`${quality}\n`);
  });
  server.on("error", stop).listen(pipe, () => {
    if (closed) return;
    const config = JSON.stringify({
      target,
      pipe,
      watch,
      watchLifetime: IDLE_TIMEOUT_MS + READ_TIMEOUT_MS,
      worldName: `Pocket-${randomUUID()}`,
    });
    const args = target.serverName ? [`--ego-server-name=${target.serverName}`] : [];
    args.push("nodejs", "-e", `const {target,pipe,watch,watchLifetime,worldName}=${config};\n${captureScript}`);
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
      quality = Math.max(40, Math.min(92, Math.round(q)));
      clearTimeout(timer);
      timer = setTimeout(stop, READ_TIMEOUT_MS);
      return new Promise((resolve) => {
        pending = resolve;
        socket?.write(`${quality}\n`);
      });
    },
  };
}
