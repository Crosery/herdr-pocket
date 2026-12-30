import type { AssistantState } from "@herdr-pocket/protocol";

/**
 * Viewer-scoped in-memory `ETag` helper for Mobile `GET /v1/assistant` (`If-None-Match` -> 304).
 *
 * Invariants:
 * 1. In RAM only — never persists to AsyncStorage and never puts raw tokens in cache keys or logs.
 * 2. Monotonic `cacheEpoch` prevents late/aborted responses from overwriting newer viewer/generation ETags.
 * 3. ETag is committed ONLY after `res.ok` and valid JSON body parsing; a `200` without `ETag` clears old ETag.
 * 4. `304 Not Modified` is accepted ONLY when `If-None-Match` was actually sent, epoch matches, and any returned
 *    `ETag` matches the sent validator; otherwise rejects bare 304 or performs at most ONE unconditional retry.
 * 5. Explicit HTTP errors (`4xx`/`5xx`) fail in a single request without amplification.
 */

let slot: { server: string; tokenSig: string; etag: string } | null = null;
let cacheEpoch = 0;
let lastOwnedLoadError: string | null = null;

export function recordMobileAssistantLoadError(error: string | null): void {
  lastOwnedLoadError = typeof error === "string" && error ? error : null;
}

export function consumeOwnedMobileAssistantLoadError(currentError: string | null | undefined): boolean {
  if (!lastOwnedLoadError || !currentError || currentError !== lastOwnedLoadError) return false;
  lastOwnedLoadError = null;
  return true;
}

function tokenSigOf(tok: string | null | undefined): string {
  if (!tok) return "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < tok.length; i += 1) {
    const ch = tok.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function normEtag(etag: string | null | undefined): string {
  return typeof etag === "string" ? etag.trim() : "";
}

function matchesEtag(sent: string, received: string): boolean {
  const s = sent.replace(/^W\//i, "").trim();
  const r = received.replace(/^W\//i, "").trim();
  return Boolean(s && r && s === r);
}

export function clearMobileAssistantStateEtag(): void {
  slot = null;
  lastOwnedLoadError = null;
  cacheEpoch += 1;
}

function commitMobileEtag(
  startedEpoch: number,
  signal: AbortSignal,
  base: string,
  sig: string,
  etag: string | null,
): void {
  if (signal.aborted || startedEpoch !== cacheEpoch) return;
  if (!etag) {
    if (slot && slot.server === base && slot.tokenSig === sig) slot = null;
    cacheEpoch += 1;
    return;
  }
  slot = { server: base, tokenSig: sig, etag };
  cacheEpoch += 1;
}

async function mobileFetchOnce(opts: {
  base: string;
  token: string | null;
  signal: AbortSignal;
  timeoutMs: number;
  fetchFn: typeof fetch;
  ifNoneMatch?: string;
}): Promise<Response> {
  const abort = new AbortController();
  let timedOut = false;
  const onAbort = () => abort.abort();
  if (opts.signal.aborted) abort.abort();
  else opts.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, opts.timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    return await opts.fetchFn(`${opts.base}/v1/assistant`, {
      method: "GET",
      signal: abort.signal,
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.ifNoneMatch ? { "if-none-match": opts.ifNoneMatch } : {}),
      },
    });
  } catch (err) {
    if (abort.signal.aborted && !timedOut) throw err;
    throw new Error("连不上服务器，检查一下网络");
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onAbort);
  }
}

async function parseMobileOkState(res: Response): Promise<AssistantState> {
  const parsed = (await res.json()) as unknown;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as { ok?: unknown }).ok === false ||
    !Array.isArray((parsed as { items?: unknown }).items)
  ) {
    throw new Error("服务器返回了无效的助理状态");
  }
  return parsed as AssistantState;
}

async function throwMobileHttpError(res: Response): Promise<never> {
  let msg: string | undefined;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (typeof body?.error?.message === "string" && body.error.message.trim()) {
      msg = body.error.message.trim();
    }
  } catch {
    // Non-JSON error body.
  }
  throw new Error(msg ?? (res.status === 404 ? "服务器还没有助理功能，需要先更新服务器" : `出错了（${res.status}）`));
}

export async function fetchMobileAssistantStateConditional(opts: {
  server: string;
  token: string | null;
  signal: AbortSignal;
  timeoutMs: number;
  allowConditional: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ notModified: true } | { notModified: false; state: AssistantState }> {
  const base = opts.server.trim().replace(/\/+$/, "");
  const sig = tokenSigOf(opts.token);
  const startedEpoch = cacheEpoch;
  const sentEtag =
    opts.allowConditional && slot && slot.server === base && slot.tokenSig === sig ? slot.etag : undefined;
  const fetchFn = opts.fetchImpl ?? fetch;

  const res = await mobileFetchOnce({
    base,
    token: opts.token,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    fetchFn,
    ifNoneMatch: sentEtag,
  });

  if (res.status === 304) {
    if (!sentEtag) {
      throw new Error("服务器异常返回了 304");
    }
    const resEtag = normEtag(res.headers?.get?.("etag"));
    const slotValid =
      !opts.signal.aborted &&
      startedEpoch === cacheEpoch &&
      slot?.server === base &&
      slot?.tokenSig === sig &&
      slot?.etag === sentEtag &&
      (!resEtag || matchesEtag(sentEtag, resEtag));
    if (slotValid) {
      return { notModified: true };
    }
    // Mismatched 304 validator or superseded epoch: clear stale slot and perform AT MOST ONE unconditional retry.
    if (startedEpoch === cacheEpoch) commitMobileEtag(startedEpoch, opts.signal, base, sig, null);
    const retryEpoch = cacheEpoch;
    const retryRes = await mobileFetchOnce({
      base,
      token: opts.token,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      fetchFn,
    });
    if (!retryRes.ok) await throwMobileHttpError(retryRes);
    const retryState = await parseMobileOkState(retryRes);
    const retryEtag = normEtag(retryRes.headers?.get?.("etag")) || null;
    commitMobileEtag(retryEpoch, opts.signal, base, sig, retryEtag);
    return { notModified: false, state: retryState };
  }

  if (!res.ok) await throwMobileHttpError(res);

  const state = await parseMobileOkState(res);
  const resEtag = normEtag(res.headers?.get?.("etag")) || null;
  commitMobileEtag(startedEpoch, opts.signal, base, sig, resEtag);
  return { notModified: false, state };
}
