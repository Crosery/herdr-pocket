import type { AssistantState } from "@herdr-pocket/protocol";
import { restRequest } from "./relay";

/**
 * Viewer-scoped in-memory `ETag` cache for `GET /v1/assistant` conditional requests (`If-None-Match` -> 304).
 *
 * Security & correctness invariants:
 * 1. Bound strictly to `(normalizedServer, nonSecretTokenHash)` in RAM only; NEVER persisted to disk/localStorage
 *    and NEVER puts raw tokens in cache keys, headers, or logs.
 * 2. Monotonic epoch fence (`cacheEpoch`): cleared/bumped on teardown, logout, server/token switch, or newer
 *    commit — a late/aborted GET can NEVER overwrite a newer viewer's or newer generation's ETag.
 * 3. Commit-after-valid-body: ETag is ONLY committed AFTER `res.ok` AND full JSON body parsing succeeds.
 *    A `200 OK` without an `ETag` header explicitly clears the cached ETag for that slot.
 * 4. Strict `304 Not Modified` verification: accepted ONLY when `If-None-Match` was sent, epoch matches, and
 *    any returned `ETag` matches the sent validator; otherwise clears the stale ETag and performs at most ONE
 *    unconditional fallback read (never silently accepts a bare or mismatched 304).
 * 5. Explicit HTTP errors (`4xx`/`5xx`, e.g. `503`) propagate directly without retrying/amplifying via `restRequest`;
 *    fallback to `restRequest` occurs ONLY on transport/TLS exceptions where no HTTP response arrived.
 */

interface AssistantStateEtagSlot {
  server: string;
  tokenDigest: string;
  etag: string;
}

let activeSlot: AssistantStateEtagSlot | null = null;
let cacheEpoch = 0;
let lastOwnedLoadError: string | null = null;

export function recordAssistantLoadError(error: string | null): void {
  lastOwnedLoadError = typeof error === "string" && error ? error : null;
}

export function consumeOwnedAssistantLoadError(currentError: string | null | undefined): boolean {
  if (!lastOwnedLoadError || !currentError || currentError !== lastOwnedLoadError) return false;
  lastOwnedLoadError = null;
  return true;
}

function hashTokenPrivate(token: string | undefined | null): string {
  if (!token) return "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function normServer(server: string): string {
  return server.trim().replace(/\/+$/, "");
}

function normalizeEtagValue(etag: string | null | undefined): string {
  return typeof etag === "string" ? etag.trim() : "";
}

function matchesEtagValidator(sent: string, received: string): boolean {
  const s = sent.replace(/^W\//i, "").trim();
  const r = received.replace(/^W\//i, "").trim();
  return Boolean(s && r && s === r);
}

export function clearAssistantStateEtagCache(): void {
  activeSlot = null;
  lastOwnedLoadError = null;
  cacheEpoch += 1;
}

export function getAssistantStateEtag(server: string, token: string | undefined): string | null {
  if (!activeSlot) return null;
  if (activeSlot.server !== normServer(server) || activeSlot.tokenDigest !== hashTokenPrivate(token)) {
    return null;
  }
  return activeSlot.etag;
}

export function recordAssistantStateEtag(
  server: string,
  token: string | undefined,
  etag: string | null | undefined,
): void {
  const base = normServer(server);
  const digest = hashTokenPrivate(token);
  const clean = normalizeEtagValue(etag);
  if (!clean) {
    if (activeSlot && activeSlot.server === base && activeSlot.tokenDigest === digest) {
      activeSlot = null;
    }
    cacheEpoch += 1;
    return;
  }
  activeSlot = { server: base, tokenDigest: digest, etag: clean };
  cacheEpoch += 1;
}

function commitAfterValidBody(
  startedEpoch: number,
  signal: AbortSignal,
  server: string,
  token: string | undefined,
  etag: string | null | undefined,
): void {
  if (signal.aborted || startedEpoch !== cacheEpoch) return;
  recordAssistantStateEtag(server, token, etag);
}

function parseValidAssistantState(raw: unknown): AssistantState {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    (raw as { ok?: unknown }).ok === false ||
    !Array.isArray((raw as { items?: unknown }).items)
  ) {
    throw new Error("服务器返回了无效的助理状态");
  }
  return raw as AssistantState;
}

export type ConditionalAssistantStateResult =
  | { notModified: true }
  | { notModified: false; state: AssistantState; etag: string | null };

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function fetchDirectOnce(opts: {
  base: string;
  token: string | undefined;
  controller: AbortController;
  timeoutMs: number;
  fetchFn: typeof fetch;
  ifNoneMatch: string | null;
}): Promise<Response> {
  const abort = new AbortController();
  const onCallerAbort = () => abort.abort();
  if (opts.controller.signal.aborted) abort.abort();
  else opts.controller.signal.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.ifNoneMatch) headers["if-none-match"] = opts.ifNoneMatch;
    return await opts.fetchFn(`${opts.base}/v1/assistant`, {
      method: "GET",
      credentials: "same-origin",
      headers,
      signal: abort.signal,
    });
  } finally {
    clearTimeout(timer);
    opts.controller.signal.removeEventListener("abort", onCallerAbort);
  }
}

async function parseErrorResponse(res: Response): Promise<HttpStatusError> {
  let msg = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (typeof body?.error?.message === "string" && body.error.message.trim()) {
      msg = body.error.message.trim();
    }
  } catch {
    // Keep status error message when error body is not JSON.
  }
  return new HttpStatusError(res.status, msg);
}

export async function fetchAssistantStateConditional(opts: {
  server: string;
  token: string | undefined;
  controller: AbortController;
  timeoutMs: number;
  allowConditional: boolean;
  fetchImpl?: typeof fetch;
}): Promise<ConditionalAssistantStateResult> {
  const base = normServer(opts.server);
  const startedEpoch = cacheEpoch;
  const sentEtag = opts.allowConditional ? getAssistantStateEtag(base, opts.token) : null;
  const fetchFn = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);

  if (sentEtag && fetchFn) {
    let res: Response | null = null;
    try {
      res = await fetchDirectOnce({
        base,
        token: opts.token,
        controller: opts.controller,
        timeoutMs: opts.timeoutMs,
        fetchFn,
        ifNoneMatch: sentEtag,
      });
    } catch (err) {
      if (opts.controller.signal.aborted) throw err;
      // Network/WebView TLS failure: fall through once to restRequest (supports native HTTP fallback).
    }

    if (res) {
      if (res.status === 304) {
        const resEtag = normalizeEtagValue(res.headers?.get?.("etag"));
        const slotMatches =
          !opts.controller.signal.aborted &&
          startedEpoch === cacheEpoch &&
          getAssistantStateEtag(base, opts.token) === sentEtag &&
          (!resEtag || matchesEtagValidator(sentEtag, resEtag));
        if (slotMatches) {
          return { notModified: true };
        }
        // Invalid/mismatched 304 validator or superseded cache: invalidate and do AT MOST ONE unconditional read.
        if (startedEpoch === cacheEpoch) recordAssistantStateEtag(base, opts.token, null);
        const retryEpoch = cacheEpoch;
        const retryRes = await fetchDirectOnce({
          base,
          token: opts.token,
          controller: opts.controller,
          timeoutMs: opts.timeoutMs,
          fetchFn,
          ifNoneMatch: null,
        });
        if (!retryRes.ok) throw await parseErrorResponse(retryRes);
        const retryEtag = normalizeEtagValue(retryRes.headers?.get?.("etag")) || null;
        const retryState = parseValidAssistantState(await retryRes.json());
        commitAfterValidBody(retryEpoch, opts.controller.signal, base, opts.token, retryEtag);
        return { notModified: false, state: retryState, etag: retryEtag };
      }
      if (res.ok) {
        const nextEtag = normalizeEtagValue(res.headers?.get?.("etag")) || null;
        const state = parseValidAssistantState(await res.json());
        commitAfterValidBody(startedEpoch, opts.controller.signal, base, opts.token, nextEtag);
        return { notModified: false, state, etag: nextEtag };
      }
      // Explicit HTTP error (e.g. 401/403/503): DO NOT amplify via restRequest fallback!
      throw await parseErrorResponse(res);
    }
  }

  // Direct unconditional path when custom fetchImpl is injected (tests / controlled transport).
  if (!sentEtag && fetchFn && opts.fetchImpl) {
    const res = await fetchDirectOnce({
      base,
      token: opts.token,
      controller: opts.controller,
      timeoutMs: opts.timeoutMs,
      fetchFn,
      ifNoneMatch: null,
    });
    if (!res.ok) throw await parseErrorResponse(res);
    const nextEtag = normalizeEtagValue(res.headers?.get?.("etag")) || null;
    const state = parseValidAssistantState(await res.json());
    commitAfterValidBody(startedEpoch, opts.controller.signal, base, opts.token, nextEtag);
    return { notModified: false, state, etag: nextEtag };
  }

  // Unconditional restRequest path: buffer ETag header and commit ONLY after valid body resolution!
  let pendingEtag: string | null = null;
  let sawHeaders = false;
  const rawState = await restRequest<AssistantState>(base, "/v1/assistant", {
    method: "GET",
    token: opts.token,
    timeoutMs: opts.timeoutMs,
    signal: opts.controller.signal,
    onResponseHeaders: (headers) => {
      sawHeaders = true;
      pendingEtag = normalizeEtagValue(headers.get("etag")) || null;
    },
  });
  const state = parseValidAssistantState(rawState);
  if (sawHeaders) {
    commitAfterValidBody(startedEpoch, opts.controller.signal, base, opts.token, pendingEtag);
  }
  return { notModified: false, state, etag: pendingEtag };
}
