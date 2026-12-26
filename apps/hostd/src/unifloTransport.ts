import http from "node:http";
import { Worker } from "node:worker_threads";
import { parseLiveFrame, type LiveFrame, type LiveMessage } from "./unifloStream.ts";
import { measureHostStage, queuedHostOperation, type QueueStage } from "./hostStages.ts";

/** Captured at module load so unit tests overriding `globalThis.fetch` keep intercepting cleanly. */
const NATIVE_FETCH = globalThis.fetch;

/**
 * Shared HTTP/1.1 keep-alive agent for local `http://` Uniflo traffic.
 * Avoids Node v26 undici loopback `fetch()` stalls (~449ms p50 -> ~0.5ms p50).
 * Node's `http.Agent.keepSocketAlive()` unrefs idle sockets automatically, and `UnifloAdapter.stop()`
 * destroys sockets matching the adapter's origin so test servers close immediately.
 */
export const LOOPBACK_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  maxSockets: 16,
  keepAliveMsecs: 30_000,
});
LOOPBACK_HTTP_AGENT.on("free", (socket) => {
  socket.unref?.();
});
/** Separate bounded keep-alive pool so background scans never starve interactive history scroll-up. */
export const LOOPBACK_BACKGROUND_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  maxSockets: 6,
  keepAliveMsecs: 30_000,
});
LOOPBACK_BACKGROUND_HTTP_AGENT.on("free", (socket) => {
  socket.unref?.();
});
export function shouldUseKeepAliveHttp(url: string): boolean {
  return url.startsWith("http://") && globalThis.fetch === NATIVE_FETCH;
}

export function destroyLoopbackAgentSocketsForBase(agent: http.Agent, baseUrl: string): void {
  let prefix: string | null = null;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "http:") return;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = u.port || "80";
    prefix = `${host}:${port}:`;
  } catch {
    return;
  }
  for (const bucket of [agent.freeSockets, agent.sockets]) {
    for (const [name, sockets] of Object.entries(bucket)) {
      if (!name.startsWith(prefix) || !sockets) continue;
      for (const sock of [...sockets]) {
        sock.destroy();
      }
    }
  }
}

type Priority = "interactive" | "background";
interface RequestOptions {
  headers?: Record<string, string>;
  priority?: Priority;
  timeoutMs?: number;
  signal?: AbortSignal;
}
interface Deadline {
  signal: AbortSignal;
  check: () => void;
}

/** Start once, before admission. The same signal follows every socket attempt and parser. */
async function withDeadline<T>(opts: RequestOptions, task: (deadline: Deadline) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = opts.timeoutMs ?? 0;
  const until = timeout > 0 ? performance.now() + timeout : Infinity;
  const expire = () => controller.abort(Object.assign(new Error(`Request timed out after ${timeout}ms`), { name: "TimeoutError" }));
  const abort = () => controller.abort();
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener("abort", abort, { once: true });
  const timer = timeout > 0 ? setTimeout(expire, timeout) : undefined;
  timer?.unref?.();
  const check = () => {
    // A socket callback or worker message may win the race against an overdue timers phase.
    if (!signal.aborted && performance.now() >= until) expire();
    signal.throwIfAborted();
  };
  try {
    check();
    const value = await task({ signal, check });
    check();
    return value;
  } catch (err) {
    check();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abort);
  }
}

type Release = () => void;
/** Bounded FIFO semaphore. A cancelled waiter never consumes a future permit. */
export class BoundedUnifloSemaphore {
  private readonly limit: number;
  private readonly metric: QueueStage;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(limit: number, metric: QueueStage = "httpWait") {
    this.limit = Math.max(1, Math.floor(limit));
    this.metric = metric;
  }

  get inFlight(): number { return this.active; }

  async acquire(signal: AbortSignal): Promise<Release> {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
      return this.makeRelease();
    }
    return new Promise((resolve, reject) => {
      const finish = queuedHostOperation(this.metric, this.queue.length + 1);
      const grant = () => {
        finish();
        signal.removeEventListener("abort", cancel);
        resolve(this.makeRelease());
      };
      const cancel = () => {
        finish();
        const index = this.queue.indexOf(grant);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason);
      };
      this.queue.push(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private makeRelease(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    };
  }
}

type RawResponse = { ok: boolean; status: number; body: Buffer[] | string };
const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "HPE_INVALID_EOF_STATE", "ERR_STREAM_PREMATURE_CLOSE"]);

/** Null is exclusively a retryable early close of a reused socket. Never retry an HTTP status. */
function httpAttempt(
  url: string, opts: RequestOptions, { signal, check }: Deadline, canRetry: boolean,
): Promise<RawResponse | null> {
  check();
  const agent = opts.priority === "background" ? LOOPBACK_BACKGROUND_HTTP_AGENT : LOOPBACK_HTTP_AGENT;
  return new Promise((resolve, reject) => {
    let settled = false;
    let errorStatus: number | undefined;
    const settle = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const fail = (err: NodeJS.ErrnoException) => {
      if (!settle()) return;
      // A truncated error response still proves its HTTP status (notably stale 404/410 bindings).
      if (errorStatus !== undefined) resolve({ ok: false, status: errorStatus, body: [] });
      else if (canRetry && req.reusedSocket && !signal.aborted && RESET_CODES.has(err.code ?? "")) resolve(null);
      else reject(err);
    };
    const req = http.request(url, { method: "GET", agent, headers: opts.headers }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300) errorStatus = status;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      res.on("end", () => {
        if (settle()) resolve({ ok: status >= 200 && status < 300, status, body: chunks });
      });
      res.on("error", fail);
      res.on("close", () => {
        if (!res.complete) fail(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
      });
    });
    const onAbort = () => {
      if (!settle()) return;
      req.destroy();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", fail);
    req.end();
  });
}

/** Keep the deadline even when a substitute fetch implementation ignores AbortSignal. */
async function fetchBody(url: string, opts: RequestOptions, { signal }: Deadline): Promise<RawResponse> {
  const request = async () => {
    const res = await fetch(url, { headers: opts.headers, signal });
    signal.throwIfAborted();
    if (typeof res.arrayBuffer !== "function") return { ok: res.ok, status: res.status, body: await res.text() };
    const bytes = Buffer.from(await res.arrayBuffer());
    // Match Response.text()'s UTF-8 BOM handling while leaving large payloads undecoded.
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    return { ok: res.ok, status: res.status, body: [bom ? bytes.subarray(3) : bytes] };
  };
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    request().then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

async function requestBody(url: string, opts: RequestOptions, deadline: Deadline): Promise<RawResponse> {
  deadline.check();
  if (!shouldUseKeepAliveHttp(url)) return fetchBody(url, opts, deadline);
  const first = await httpAttempt(url, opts, deadline, true);
  return first ?? (await httpAttempt(url, opts, deadline, false))!;
}

function asText(body: RawResponse["body"]): string {
  return typeof body === "string" ? body : Buffer.concat(body).toString("utf8");
}

export function httpGetText(url: string, opts: RequestOptions): Promise<{ ok: boolean; status: number; body: string }> {
  return withDeadline(opts, async (deadline) => {
    const res = await requestBody(url, opts, deadline);
    return { ...res, body: asText(res.body) };
  });
}

// Large escaped transcript pages reached a frame's worth of UTF-8 decode + parse work around
// 8 MiB in local probes. Below that, avoid the much higher startup cost of a worker.
export const UNIFLO_JSON_WORKER_BYTES = 8 * 1024 * 1024;
// One transient parser per process bounds peak heap amplification across all adapters.
const parser = new BoundedUnifloSemaphore(1, "parserWait");

/** Small live records stay synchronous. Larger ones share the HTTP parser slot
 * rather than starting an independent, unbounded set of workers on reconnect. */
export function parseStreamRecord(frame: Extract<LiveFrame, { kind: "frame" }>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (frame.length < UNIFLO_JSON_WORKER_BYTES) {
    return measureHostStage("streamDecode", () => {
      const b = frame.parts.length === 1 ? frame.parts[0]! : Buffer.concat(frame.parts, frame.length);
      return parseLiveFrame(b.toString("utf8"));
    }, frame.length);
  }
  return parseResponse(frame.parts, { signal, check: () => signal.throwIfAborted() }, true) as Promise<LiveMessage | undefined>;
}

async function parseResponse(body: RawResponse["body"], deadline: Deadline, stream = false): Promise<unknown> {
  deadline.check();
  const size = typeof body === "string" ? Buffer.byteLength(body) : body.reduce((n, b) => n + b.length, 0);
  if (size < UNIFLO_JSON_WORKER_BYTES) return measureHostStage("pageDecode", () => JSON.parse(asText(body)), size);
  const release = await parser.acquire(deadline.signal);
  let worker: Worker;
  try {
    deadline.check();
    // Copy into an owned buffer once. Never transfer pooled network slabs or duplicate a giant UTF-16 string.
    const bytes = measureHostStage("workerCopy", () => {
      const data = new Uint8Array(size);
      if (typeof body === "string") new TextEncoder().encodeInto(body, data);
      else {
        let offset = 0;
        for (const block of body) {
          data.set(block, offset);
          offset += block.length;
        }
      }
      return data;
    }, size);
    deadline.check();
    worker = new Worker(new URL("./unifloJsonWorker.ts", import.meta.url), {
      workerData: stream ? { stream: bytes.buffer } : bytes.buffer, transferList: [bytes.buffer], execArgv: [], env: {},
    });
  } catch (err) {
    release();
    throw err;
  }
  const { signal } = deadline;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      void worker.terminate().catch(() => {});
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    let delivered = false;
    worker.once("message", (value) => { delivered = true; resolve(value); });
    worker.once("error", reject);
    worker.once("exit", () => {
      signal.removeEventListener("abort", cancel);
      release();
      if (!delivered) reject(new Error("Uniflo JSON worker exited without a response"));
    });
  });
}

export function getUnifloJson(
  base: string, path: string, semaphore: BoundedUnifloSemaphore, opts: RequestOptions,
): Promise<unknown> {
  return withDeadline(opts, async (deadline) => {
    const release = await semaphore.acquire(deadline.signal);
    try {
      const res = await requestBody(base + path, opts, deadline);
      if (!res.ok) throw Object.assign(new Error(`uniflo ${path}: ${res.status}`), { status: res.status });
      return await parseResponse(res.body, deadline);
    } finally {
      release();
    }
  });
}

export function httpOpenStream(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; stream: AsyncIterable<Uint8Array>; close: () => void }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    const req = http.request(url, { method: "GET", agent: false, headers }, (res) => {
      activeRes = res;
      const status = res.statusCode ?? 0;
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      const close = () => {
        signal.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
      };
      resolve({
        ok: status >= 200 && status < 300,
        status,
        stream: res,
        close,
      });
    });
    const onAbort = () => {
      req.destroy();
      activeRes?.destroy();
      if (!settled) {
        settled = true;
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        reject(err);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}
