/**
 * Token-Free Relay WebSocket & Notify Authentication Client (M-02).
 *
 * Implements the cross-client Relay authentication contract (`POST /v1/auth/stream-ticket`
 * + `Sec-WebSocket-Protocol` subprotocol negotiation) so plaintext `hp_*` device tokens NEVER
 * appear in WebSocket URL query strings (preventing reverse-proxy / Nginx access-log leaks),
 * while remaining 100% backward compatible with legacy Relays (`<= beta.29`) via automatic
 * `404` fallback.
 *
 * Auth priority:
 * 1. Native React Native (`ios` / `android`): `Authorization: Bearer <token>` upgrade header
 *    (0 extra RTT, zero URL secrets, synchronous WebSocket construction).
 * 2. Browser / WebView / HarmonyOS (`Platform.OS === "web"` or without custom WS header support):
 *    a) `POST /v1/auth/stream-ticket` (`Authorization: Bearer <token>`, `{ scope }`) ->
 *       `new WebSocket(cleanUrl, ["herdr-pocket-v1", "herdr-ticket." + ticket])`
 *    b) Legacy Relay `404`: transparent fallback to `?token=<token>` query parameter
 *    c) Transient 5xx/network error on ticket fetch: `["herdr-pocket-v1", "herdr-auth." + token]`
 */
import * as ReactNative from "react-native";

export const RELAY_STREAM_TICKET_PATH = "/v1/auth/stream-ticket";
export const RELAY_WS_SUBPROTOCOL_V1 = "herdr-pocket-v1";
export const RELAY_WS_TICKET_SUBPROTOCOL_PREFIX = "herdr-ticket.";
export const RELAY_WS_AUTH_SUBPROTOCOL_PREFIX = "herdr-auth.";
const STREAM_TICKET_TIMEOUT_MS = 8_000;

export type RelayStreamTicketScope = "ws" | "notify" | "live" | "any";

export type StreamTicketOutcome =
  | { kind: "ticket"; ticket: string; expiresAt: number; ttlMs: number; scope: RelayStreamTicketScope }
  | { kind: "legacy_unsupported" }
  | { kind: "unauthorized" }
  | { kind: "error"; message: string };

export type RNWebSocketCtor = new (
  url: string,
  protocols?: string | string[] | null,
  options?: { headers?: Record<string, string> },
) => WebSocket;

/**
 * Returns true when the current runtime accepts React Native's 3-argument
 * `new WebSocket(url, protocols, { headers })` extension (native iOS/Android & Node test mocks).
 */
export function supportsCustomWsHeaders(platformOsOverride?: string): boolean {
  const os = String(
    platformOsOverride ?? (ReactNative as { Platform?: { OS?: string } }).Platform?.OS ?? "ios",
  )
    .trim()
    .toLowerCase();
  return os !== "web" && os !== "harmony" && os !== "ohos";
}

/** Converts an HTTP(S) Relay base URL + endpoint path into a clean WS(S) URL with zero token query params. */
export function buildCleanRelayWsUrl(
  server: string,
  path: "/v1/ws" | "/v1/notify" | "/v1/assistant/live",
  query?: Record<string, string | number | undefined>,
): string {
  const base = `${server.trim().replace(/\/+$/, "").replace(/^http/i, "ws")}${path}`;
  if (!query) return base;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || k === "token" || k === "ticket") continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `${base}?${parts.join("&")}` : base;
}

/** Builds clean URL + RFC 6455 `Sec-WebSocket-Protocol` subprotocol list for ticket or bearer auth. */
export function buildSubprotocolWsAuth(
  cleanUrl: string,
  secret: string,
  mode: "ticket" | "auth",
): { url: string; protocols: [string, string] } {
  const prefix = mode === "ticket" ? RELAY_WS_TICKET_SUBPROTOCOL_PREFIX : RELAY_WS_AUTH_SUBPROTOCOL_PREFIX;
  return {
    url: cleanUrl,
    protocols: [RELAY_WS_SUBPROTOCOL_V1, `${prefix}${secret}`],
  };
}

/** Requests a 30s single-use WebSocket stream ticket from `POST /v1/auth/stream-ticket`. */
export async function requestRelayStreamTicket(
  server: string,
  token: string,
  scope: RelayStreamTicketScope = "ws",
  fetchImpl: typeof fetch = fetch,
): Promise<StreamTicketOutcome> {
  const cleanServer = server.trim().replace(/\/+$/, "");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), STREAM_TICKET_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${cleanServer}${RELAY_STREAM_TICKET_PATH}`, {
      method: "POST",
      signal: abort.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scope }),
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { kind: "legacy_unsupported" };
    }
    if (res.status === 401 || res.status === 403) {
      return { kind: "unauthorized" };
    }
    if (!res.ok) {
      return { kind: "error", message: `HTTP ${res.status}` };
    }
    const body = (await res.json().catch(() => null)) as {
      ticket?: unknown;
      expiresAt?: unknown;
      ttlMs?: unknown;
      scope?: unknown;
    } | null;
    if (!body || typeof body.ticket !== "string" || !/^[A-Za-z0-9_-]{8,}$/.test(body.ticket)) {
      return { kind: "error", message: "invalid stream ticket response" };
    }
    return {
      kind: "ticket",
      ticket: body.ticket,
      expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : Date.now() + 30_000,
      ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : 30_000,
      scope:
        body.scope === "ws" || body.scope === "notify" || body.scope === "live" || body.scope === "any"
          ? body.scope
          : scope,
    };
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export interface OpenRelayWsParams {
  server: string;
  path: "/v1/ws" | "/v1/notify" | "/v1/assistant/live";
  token: string;
  scope?: RelayStreamTicketScope;
  query?: Record<string, string | number | undefined>;
  platformOs?: string;
  WebSocketCtor?: RNWebSocketCtor;
  fetchImpl?: typeof fetch;
}

export interface OpenedRelayWsResult {
  ws: WebSocket;
  authMode: "header" | "subprotocol_ticket" | "subprotocol_auth" | "legacy_query_token";
  url: string;
}

/**
 * Synchronously opens a Relay WebSocket using the `Authorization: Bearer` upgrade header
 * when running on native iOS/Android (zero URL query secrets, zero extra RTT).
 */
export function openNativeHeaderRelayWebSocket(params: OpenRelayWsParams): OpenedRelayWsResult {
  const Ctor = params.WebSocketCtor ?? (WebSocket as unknown as RNWebSocketCtor);
  const url = buildCleanRelayWsUrl(params.server, params.path, params.query);
  const ws = new Ctor(url, null, { headers: { Authorization: `Bearer ${params.token}` } });
  return { ws, authMode: "header", url };
}

/**
 * Opens an authenticated Relay WebSocket across ALL runtimes:
 * - Native iOS/Android -> `Authorization: Bearer` upgrade header (0 URL secrets)
 * - Web / HarmonyOS / WebView -> `POST /v1/auth/stream-ticket` + `Sec-WebSocket-Protocol`
 *   with automatic `404` legacy Relay fallback and `herdr-auth.` transient fallback.
 */
export async function openAuthenticatedRelayWebSocket(
  params: OpenRelayWsParams,
): Promise<{ kind: "opened"; result: OpenedRelayWsResult } | { kind: "unauthorized" }> {
  const Ctor = params.WebSocketCtor ?? (WebSocket as unknown as RNWebSocketCtor);
  const cleanUrl = buildCleanRelayWsUrl(params.server, params.path, params.query);

  if (supportsCustomWsHeaders(params.platformOs)) {
    const ws = new Ctor(cleanUrl, null, { headers: { Authorization: `Bearer ${params.token}` } });
    return { kind: "opened", result: { ws, authMode: "header", url: cleanUrl } };
  }

  const scope: RelayStreamTicketScope =
    params.scope ??
    (params.path === "/v1/notify" ? "notify" : params.path === "/v1/assistant/live" ? "live" : "ws");
  const ticketRes = await requestRelayStreamTicket(params.server, params.token, scope, params.fetchImpl);

  if (ticketRes.kind === "unauthorized") {
    return { kind: "unauthorized" };
  }
  if (ticketRes.kind === "ticket") {
    const { url, protocols } = buildSubprotocolWsAuth(cleanUrl, ticketRes.ticket, "ticket");
    const ws = new Ctor(url, protocols);
    return { kind: "opened", result: { ws, authMode: "subprotocol_ticket", url } };
  }
  if (ticketRes.kind === "legacy_unsupported") {
    const sep = cleanUrl.includes("?") ? "&" : "?";
    const legacyUrl = `${cleanUrl}${sep}token=${encodeURIComponent(params.token)}`;
    const ws = new Ctor(legacyUrl);
    return { kind: "opened", result: { ws, authMode: "legacy_query_token", url: legacyUrl } };
  }
  const { url, protocols } = buildSubprotocolWsAuth(cleanUrl, params.token, "auth");
  const ws = new Ctor(url, protocols);
  return { kind: "opened", result: { ws, authMode: "subprotocol_auth", url } };
}
