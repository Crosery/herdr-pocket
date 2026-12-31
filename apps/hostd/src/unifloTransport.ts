import http from "node:http";
import { parseLiveFrame, type LiveFrame, type LiveMessage } from "./unifloStream.ts";
import { measureHostStage, queuedHostOperation, type QueueStage } from "./hostStages.ts";
import { clampClientTimeoutMs } from "./unifloHistoryCoalesce.ts";
import { defaultUnifloWorkerPool, type UnifloDecodePriority } from "./unifloJsonWorkerPool.ts";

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

/** True ONLY for local loopback Uniflo HTTP endpoints (`127.0.0.1`, `localhost`, `[::1]`). */
export function isLoopbackHttpBase(base: string): boolean {
  try {
    const u = new URL(base);
    if (u.protocol !== "http:") return false;
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

const UNIFLO_SESSION_EVENTS_PATH_RE = /^\/v1\/sessions\/[^/?]+\/events(?:$|\?)/;
const UNIFLO_SESSION_CHILDREN_PATH_RE = /^\/v1\/sessions\?(?:.*&)?q=parent(?::|%3A)/i;
const UNIFLO_SESSION_META_PATH_RE = /^\/v1\/sessions\/[^/?]+$/;
const UNIFLO_BACKGROUND_PATH_RE =
  /^\/v1\/(?:usage(?:$|\?)|sessions\/[^/?]+\/usage(?:$|\?)|sessions\?(?:.*&)?q=is:(?:root|sub)(?:&|$))/;

/** Loopback interactive `session.events` timeout budget (prevents false 5s aborts during 54-agent bursts). */
export const UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS = 15_000;
/** Loopback interactive `session.children` timeout budget (prevents 5s aborts when querying parent subagents under load). */
export const UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS = 10_000;
/** Dedicated concurrency cap for background Uniflo polls so they never crowd interactive `session.events`. */
export const UNIFLO_BACKGROUND_GATE_LIMIT = 3;
const DEFAULT_UNIFLO_GET_TIMEOUT_MS = 5_000;

export function isUnifloSessionEventsPath(path: string): boolean {
  return UNIFLO_SESSION_EVENTS_PATH_RE.test(path);
}

export function isUnifloSessionChildrenPath(path: string): boolean {
  return UNIFLO_SESSION_CHILDREN_PATH_RE.test(path);
}

export function isUnifloSessionMetaPath(path: string): boolean {
  return UNIFLO_SESSION_META_PATH_RE.test(path);
}

/** Forces background-only Uniflo endpoints (`/v1/usage`, `/sessions/<k>/usage`, periodic `is:root`/`is:sub` sweeps) onto the background lane unless explicitly overridden for urgent session binding. */
export function resolveUnifloRequestPriority(
  path: string,
  requested?: Priority,
  opts?: { bypassBackgroundLane?: boolean },
): Priority {
  if (opts?.bypassBackgroundLane && requested === "interactive") return "interactive";
  if (requested === "background" || UNIFLO_BACKGROUND_PATH_RE.test(path)) return "background";
  return "interactive";
}

/** Gives local loopback interactive `session.events` (15s), `session.children`/session metadata (10s), and background stale-refresh `/events` (10s) a resilient timeout floor when using the default 5s budget, while honoring explicit custom timeouts. */
export function resolveEffectiveUnifloTimeoutMs(
  base: string,
  path: string,
  priority: Priority,
  requestedTimeoutMs?: number,
  clientTimeoutMs?: number,
): number | undefined {
  let effective = requestedTimeoutMs;
  if (
    isLoopbackHttpBase(base) &&
    (requestedTimeoutMs === undefined || requestedTimeoutMs === DEFAULT_UNIFLO_GET_TIMEOUT_MS)
  ) {
    if (priority === "interactive") {
      if (isUnifloSessionEventsPath(path)) effective = UNIFLO_LOOPBACK_INTERACTIVE_EVENTS_TIMEOUT_MS;
      else if (isUnifloSessionChildrenPath(path) || isUnifloSessionMetaPath(path)) {
        effective = UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS;
      }
    } else if (isUnifloSessionEventsPath(path)) {
      effective = UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS;
    }
  }
  const boundedClient = clampClientTimeoutMs(clientTimeoutMs);
  if (boundedClient !== undefined) {
    return effective !== undefined ? Math.min(effective, boundedClient) : boundedClient;
  }
  return effective;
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
  if (agent === LOOPBACK_HTTP_AGENT) {
    defaultUnifloWorkerPool.drainIdle();
  }
}

type Priority = "interactive" | "background";
interface RequestOptions {
  headers?: Record<string, string>;
  priority?: Priority;
  timeoutMs?: number;
  /** Caller-imposed hard deadline (ms) that immediately aborts socket + semaphore wait on client timeout. */
  clientTimeoutMs?: number;
  signal?: AbortSignal;
  /** Allows urgent foreground session-binding root refreshes to bypass the `/v1/usage` background queue. */
  bypassBackgroundLane?: boolean;
  /** Optional adaptive byte ceiling for off-thread JSON decoding under host event-loop pressure. */
  offloadBytes?: number;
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
/** Bounded priority-aware FIFO semaphore. A cancelled waiter never consumes a future permit. */
export class BoundedUnifloSemaphore {
  private readonly limit: number;
  private readonly metric: QueueStage;
  private active = 0;
  private readonly highQueue: Array<() => void> = [];
  private readonly queue: Array<() => void> = [];

  constructor(limit: number, metric: QueueStage = "httpWait") {
    this.limit = Math.max(1, Math.floor(limit));
    this.metric = metric;
  }

  get inFlight(): number { return this.active; }

  async acquire(signal: AbortSignal, priority: "high" | "normal" = "normal"): Promise<Release> {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
      return this.makeRelease();
    }
    const bucket = priority === "high" ? this.highQueue : this.queue;
    return new Promise((resolve, reject) => {
      const finish = queuedHostOperation(this.metric, this.highQueue.length + this.queue.length + 1);
      const grant = () => {
        finish();
        signal.removeEventListener("abort", cancel);
        resolve(this.makeRelease());
      };
      const cancel = () => {
        finish();
        const index = bucket.indexOf(grant);
        if (index >= 0) bucket.splice(index, 1);
        reject(signal.reason);
      };
      bucket.push(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private makeRelease(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.highQueue.shift() ?? this.queue.shift();
      if (next) next();
      else this.active--;
    };
  }
}

const isolatedBackgroundSemaphores = new WeakMap<BoundedUnifloSemaphore, BoundedUnifloSemaphore>();

function resolveEffectiveSemaphore(
  semaphore: BoundedUnifloSemaphore,
  requestedPriority: Priority | undefined,
  effectivePriority: Priority,
): BoundedUnifloSemaphore {
  if (effectivePriority !== "background" || requestedPriority === "background") return semaphore;
  let bg = isolatedBackgroundSemaphores.get(semaphore);
  if (!bg) {
    bg = new BoundedUnifloSemaphore(UNIFLO_BACKGROUND_GATE_LIMIT, "httpWait");
    isolatedBackgroundSemaphores.set(semaphore, bg);
  }
  return bg;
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

// Offload >= 256 KiB Uniflo JSON/SSE payloads to the resident worker pool.
// Real 54-agent / 3-split bursts return 512 KiB–2 MiB pages; below 256 KiB inline V8 parse
// stays < 3ms with zero copy overhead, while >= 256 KiB leaves the main event loop immediately.
export const UNIFLO_JSON_WORKER_BYTES = 256 * 1024;

/** Small live records stay synchronous. Larger ones share the resident worker pool
 * rather than starting an independent, unbounded set of workers on reconnect. */
export function parseStreamRecord(frame: Extract<LiveFrame, { kind: "frame" }>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (frame.length < UNIFLO_JSON_WORKER_BYTES) {
    return measureHostStage("streamDecode", () => {
      const b = frame.parts.length === 1 ? frame.parts[0]! : Buffer.concat(frame.parts, frame.length);
      return parseLiveFrame(b.toString("utf8"));
    }, frame.length);
  }
  return parseResponse(frame.parts, { signal, check: () => signal.throwIfAborted() }, true, "interactive") as Promise<LiveMessage | undefined>;
}

async function parseResponse(
  body: RawResponse["body"],
  deadline: Deadline,
  stream = false,
  priority: UnifloDecodePriority = "interactive",
  offloadBytes = UNIFLO_JSON_WORKER_BYTES,
): Promise<unknown> {
  deadline.check();
  const size = typeof body === "string" ? Buffer.byteLength(body) : body.reduce((n, b) => n + b.length, 0);
  const threshold = Math.max(1024, Math.min(UNIFLO_JSON_WORKER_BYTES, offloadBytes));
  if (size < threshold) return measureHostStage("pageDecode", () => JSON.parse(asText(body)), size);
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
  return defaultUnifloWorkerPool.parse(bytes.buffer, { stream, priority, signal: deadline.signal });
}

export function getUnifloJson(
  base: string, path: string, semaphore: BoundedUnifloSemaphore, opts: RequestOptions,
): Promise<unknown> {
  const effectivePriority = resolveUnifloRequestPriority(path, opts.priority, {
    bypassBackgroundLane: opts.bypassBackgroundLane,
  });
  const effectiveSem = resolveEffectiveSemaphore(semaphore, opts.priority, effectivePriority);
  const semPriority =
    effectivePriority === "interactive" && (isUnifloSessionEventsPath(path) || isUnifloSessionChildrenPath(path))
      ? "high"
      : "normal";
  const effectiveOpts: RequestOptions = {
    ...opts,
    priority: effectivePriority,
    timeoutMs: resolveEffectiveUnifloTimeoutMs(base, path, effectivePriority, opts.timeoutMs, opts.clientTimeoutMs),
  };
  return withDeadline(effectiveOpts, async (deadline) => {
    const release = await effectiveSem.acquire(deadline.signal, semPriority);
    try {
      const res = await requestBody(base + path, effectiveOpts, deadline);
      if (!res.ok) throw Object.assign(new Error(`uniflo ${path}: ${res.status}`), { status: res.status });
      return await parseResponse(res.body, deadline, false, effectivePriority, effectiveOpts.offloadBytes);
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
