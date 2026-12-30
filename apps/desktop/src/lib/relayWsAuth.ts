/**
 * Secure Relay WebSocket authentication helpers (M-02) matching the Relay contract:
 * 1. Primary (zero query `?token=`): `Sec-WebSocket-Protocol` subprotocols
 *    - `["herdr-pocket-v1", "herdr-ticket.<hst_...>"]` after `POST /v1/auth/stream-ticket`
 *    - `["herdr-pocket-v1", "herdr-auth.<hp_...>"]` zero-RTT subprotocol fallback
 * 2. Legacy Relay (`<= beta.29`) compatibility: caches per-server `404`/`405`/`501`
 *    on `/v1/auth/stream-ticket` and falls back to `?token=` only when confirmed legacy.
 */

export const RELAY_WS_SUBPROTOCOL = "herdr-pocket-v1";
export const RELAY_WS_TICKET_SUBPROTOCOL_PREFIX = "herdr-ticket.";
export const RELAY_WS_AUTH_SUBPROTOCOL_PREFIX = "herdr-auth.";
export const RELAY_STREAM_TICKET_PATH = "/v1/auth/stream-ticket";
/** Upper bound (ms) for fetching a one-time stream ticket so WebSocket setup never stalls. */
export const RELAY_STREAM_TICKET_TIMEOUT_MS = 2_500;
/** TTL (ms) to remember a legacy Relay server that returned 404/405/501 on `/v1/auth/stream-ticket`. */
export const LEGACY_WS_AUTH_CACHE_TTL_MS = 5 * 60_000;

/** RFC 6455 Sec-WebSocket-Protocol token (`tchar`) validation regex. */
const WS_SUBPROTOCOL_TCHAR_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

export type RelayStreamTicketScope = "ws" | "notify" | "live" | "any";

export interface RelayStreamTicketSuccess {
  ok: true;
  ticket: string;
  expiresAt?: number;
  ttlMs?: number;
}

export type RelayStreamTicketResult =
  | RelayStreamTicketSuccess
  | { ok: false; reason: "legacy_unsupported" | "unauthorized" | "network_error"; status?: number };

export interface RelayWsConnectPlan {
  url: string;
  protocols?: string[];
  authMode: "ticket_subprotocol" | "token_subprotocol" | "legacy_query";
  unauthorized?: boolean;
}

const legacyServersUntil = new Map<string, number>();

function serverCacheKey(server: string): string {
  return server.trim().replace(/\/+$/, "").toLowerCase();
}

/** True when `value` contains only valid RFC 6455 `Sec-WebSocket-Protocol` characters (`tchar`). */
export function isValidWsSubprotocolValue(value: string): boolean {
  return value.length > 0 && value.length <= 512 && WS_SUBPROTOCOL_TCHAR_RE.test(value);
}

/** Builds a clean `ws://` / `wss://` URL with ZERO `token` or `ticket` query credentials. */
export function cleanWsUrlFor(server: string, path: string): string {
  const base = server.trim().replace(/\/+$/, "");
  const proto = /^http:\/\//i.test(base) ? "ws://" : "wss://";
  const host = base.replace(/^https?:\/\//i, "");
  return `${proto}${host}${path}`;
}

/** Legacy query-authenticated URL builder preserved strictly for `<= beta.29` Relay fallback. */
export function legacyQueryWsUrlFor(server: string, path: string, token: string): string {
  const clean = cleanWsUrlFor(server, path);
  const sep = path.includes("?") ? "&" : "?";
  return `${clean}${sep}token=${encodeURIComponent(token)}`;
}

/** Builds the `Sec-WebSocket-Protocol` list carrying either a one-time stream ticket or device token. */
export function buildWsAuthSubprotocols(opts: {
  ticket?: string | null;
  token?: string | null;
}): string[] | null {
  const ticket = opts.ticket?.trim();
  if (ticket && isValidWsSubprotocolValue(ticket)) {
    return [RELAY_WS_SUBPROTOCOL, `${RELAY_WS_TICKET_SUBPROTOCOL_PREFIX}${ticket}`];
  }
  const token = opts.token?.trim();
  if (token && isValidWsSubprotocolValue(token)) {
    return [RELAY_WS_SUBPROTOCOL, `${RELAY_WS_AUTH_SUBPROTOCOL_PREFIX}${token}`];
  }
  return null;
}

export function isServerMarkedLegacyWsAuth(server: string, nowMs = Date.now()): boolean {
  const key = serverCacheKey(server);
  const until = legacyServersUntil.get(key);
  if (!until) return false;
  if (nowMs >= until) {
    legacyServersUntil.delete(key);
    return false;
  }
  return true;
}

export function markServerLegacyWsAuth(server: string, nowMs = Date.now()): void {
  legacyServersUntil.set(serverCacheKey(server), nowMs + LEGACY_WS_AUTH_CACHE_TTL_MS);
}

export function clearServerLegacyWsAuth(server: string): void {
  legacyServersUntil.delete(serverCacheKey(server));
}

export function resetRelayWsAuthStateForTest(): void {
  legacyServersUntil.clear();
}

/**
 * Exchanges a device bearer token for a 30s one-time WebSocket stream ticket (`POST /v1/auth/stream-ticket`).
 * Uses `Authorization: Bearer` header only — never puts credentials in the URL query string.
 */
export async function requestRelayStreamTicket(
  server: string,
  token: string,
  scope: RelayStreamTicketScope,
  opts?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    nowMs?: number;
  },
): Promise<RelayStreamTicketResult> {
  const fetchFn = opts?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (!fetchFn) {
    return { ok: false, reason: "network_error" };
  }
  const base = server.trim().replace(/\/+$/, "");
  const url = `${base}${RELAY_STREAM_TICKET_PATH}`;
  const timeoutMs = opts?.timeoutMs ?? RELAY_STREAM_TICKET_TIMEOUT_MS;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (ctrl && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  }
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope }),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      markServerLegacyWsAuth(server, opts?.nowMs);
      return { ok: false, reason: "legacy_unsupported", status: res.status };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: "unauthorized", status: res.status };
    }
    if (!res.ok) {
      return { ok: false, reason: "network_error", status: res.status };
    }
    const body = (await res.json().catch(() => null)) as {
      ticket?: unknown;
      expiresAt?: unknown;
      ttlMs?: unknown;
    } | null;
    const ticket = typeof body?.ticket === "string" ? body.ticket.trim() : "";
    if (!ticket || !isValidWsSubprotocolValue(ticket)) {
      markServerLegacyWsAuth(server, opts?.nowMs);
      return { ok: false, reason: "legacy_unsupported", status: res.status };
    }
    clearServerLegacyWsAuth(server);
    return {
      ok: true,
      ticket,
      ...(typeof body?.expiresAt === "number" ? { expiresAt: body.expiresAt } : {}),
      ...(typeof body?.ttlMs === "number" ? { ttlMs: body.ttlMs } : {}),
    };
  } catch {
    return { ok: false, reason: "network_error" };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Probes stream ticket or marks a subprotocol-stripping proxy legacy after an unwelcomed WS close.
 * Never degrades on explicit auth rejections (4001/4401).
 */
export async function probeRelayWsAuthFallback(
  server: string,
  token: string,
  prevAuthMode: RelayWsConnectPlan["authMode"],
  closeCode: number,
): Promise<{ reconnectNow: boolean; ticket?: string }> {
  if (prevAuthMode === "legacy_query" || closeCode === 4001 || closeCode === 4401 || isServerMarkedLegacyWsAuth(server)) {
    return { reconnectNow: false };
  }
  if (prevAuthMode === "ticket_subprotocol") {
    markServerLegacyWsAuth(server);
    return { reconnectNow: true };
  }
  const res = await requestRelayStreamTicket(server, token, "ws");
  if (res.ok) return { reconnectNow: true, ticket: res.ticket };
  return { reconnectNow: res.reason === "legacy_unsupported" };
}

/**
 * Builds an immediate zero-RTT synchronous WebSocket connect plan (clean URL + `Sec-WebSocket-Protocol`).
 * Falls back to legacy `?token=` ONLY when the server was explicitly marked legacy or the token cannot
 * legally be encoded in RFC 6455 `Sec-WebSocket-Protocol`.
 */
export function buildSyncWsConnectPlan(
  server: string,
  path: string,
  token: string,
  opts?: { prefetchedTicket?: string | null; nowMs?: number },
): RelayWsConnectPlan {
  if (isServerMarkedLegacyWsAuth(server, opts?.nowMs)) {
    return { url: legacyQueryWsUrlFor(server, path, token), authMode: "legacy_query" };
  }
  const ticketProtos = opts?.prefetchedTicket
    ? buildWsAuthSubprotocols({ ticket: opts.prefetchedTicket })
    : null;
  if (ticketProtos) {
    return {
      url: cleanWsUrlFor(server, path),
      protocols: ticketProtos,
      authMode: "ticket_subprotocol",
    };
  }
  const tokenProtos = buildWsAuthSubprotocols({ token });
  if (tokenProtos) {
    return {
      url: cleanWsUrlFor(server, path),
      protocols: tokenProtos,
      authMode: "token_subprotocol",
    };
  }
  return { url: legacyQueryWsUrlFor(server, path, token), authMode: "legacy_query" };
}

/**
 * Resolves a WebSocket connect plan asynchronously by requesting a 30s one-time ticket first,
 * falling back to `Sec-WebSocket-Protocol` `herdr-auth.<token>` on transient network errors
 * and to legacy `?token=` ONLY when the Relay explicitly returns `404`/`405`/`501`.
 */
export async function resolveAsyncWsConnectPlan(
  server: string,
  path: string,
  token: string,
  scope: RelayStreamTicketScope,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; nowMs?: number },
): Promise<RelayWsConnectPlan> {
  if (isServerMarkedLegacyWsAuth(server, opts?.nowMs)) {
    return { url: legacyQueryWsUrlFor(server, path, token), authMode: "legacy_query" };
  }
  const ticketRes = await requestRelayStreamTicket(server, token, scope, opts);
  if (ticketRes.ok) {
    return {
      url: cleanWsUrlFor(server, path),
      protocols: buildWsAuthSubprotocols({ ticket: ticketRes.ticket })!,
      authMode: "ticket_subprotocol",
    };
  }
  if (ticketRes.reason === "legacy_unsupported") {
    return { url: legacyQueryWsUrlFor(server, path, token), authMode: "legacy_query" };
  }
  if (ticketRes.reason === "unauthorized") {
    return { url: cleanWsUrlFor(server, path), authMode: "ticket_subprotocol", unauthorized: true };
  }
  return buildSyncWsConnectPlan(server, path, token, { nowMs: opts?.nowMs });
}

export function openPlannedWebSocket(plan: Pick<RelayWsConnectPlan, "url" | "protocols">): WebSocket {
  return plan.protocols ? new WebSocket(plan.url, plan.protocols) : new WebSocket(plan.url);
}

export function parseUnseenRelayNotice<T extends { id: string; ts?: number }>(
  raw: unknown,
  seenIds: Set<string>,
  maxSeenIds: number,
  lastSeenTs: number,
): { notice: T; lastSeenTs: number } | null {
  if (typeof raw !== "string") return null;
  try {
    const msg = JSON.parse(raw) as { type?: string; notice?: T } | null;
    if (!msg || typeof msg !== "object" || msg.type !== "notice" || !msg.notice || seenIds.has(msg.notice.id)) return null;
    seenIds.add(msg.notice.id);
    if (seenIds.size > maxSeenIds) {
      const first = seenIds.values().next().value;
      if (first) seenIds.delete(first);
    }
    const noticeTs = typeof msg.notice.ts === "number" && Number.isFinite(msg.notice.ts) ? msg.notice.ts : Date.now();
    return { notice: msg.notice, lastSeenTs: Math.max(lastSeenTs, noticeTs, Date.now()) };
  } catch {
    return null;
  }
}
