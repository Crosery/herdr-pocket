/**
 * Short-lived single-use WebSocket / Notify stream tickets and subprotocol auth helpers (M-02).
 *
 * Security invariants:
 * 1. Long-lived `hp_*` device tokens must never ride in URL query strings on browser/WebView
 *    WebSocket upgrades (reverse-proxy access/error logs record `$request_uri`).
 * 2. `POST /v1/auth/stream-ticket` requires `Authorization: Bearer <deviceToken>` only and
 *    mints a 30s single-use RFC 6455 `tchar`-safe opaque ticket (`hst_<base64url>`).
 * 3. Tickets are stored strictly as SHA-256 hashes, bound to `(deviceId, createdAt, scope)`,
 *    and atomically deleted on first consume so replays fail immediately and device revocation
 *    invalidates outstanding tickets.
 * 4. `selectWsSubprotocol` echoes `"herdr-pocket-v1"` and never echoes credential subprotocols
 *    (`herdr-auth.*` / `herdr-ticket.*`) when a non-secret subprotocol is offered.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Device } from "@herdr-pocket/protocol";

export const STREAM_TICKET_PREFIX = "hst_";
/** Single-use ticket lifetime: 30s is ample for immediate WS handshake while bounding exposure. */
export const STREAM_TICKET_TTL_MS = 30_000;
/** Bounded in-memory capacity to prevent ticket-table memory exhaustion under bursts. */
export const MAX_PENDING_STREAM_TICKETS = 4_096;

export const WS_SUBPROTOCOL_PRIMARY = "herdr-pocket-v1";
export const WS_SUBPROTOCOL_AUTH_PREFIX = "herdr-auth.";
export const WS_SUBPROTOCOL_TICKET_PREFIX = "herdr-ticket.";

export type StreamTicketEndpoint = "ws" | "notify" | "live";
export type StreamTicketScope = StreamTicketEndpoint | "any";

export interface IssuedStreamTicket {
  readonly ticket: string;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly scope: StreamTicketScope;
}

interface StoredStreamTicket {
  readonly deviceId: string;
  readonly deviceCreatedAt: number;
  readonly scope: StreamTicketScope;
  readonly expiresAt: number;
}

export interface WsSubprotocolCredential {
  readonly kind: "auth" | "ticket";
  readonly value: string;
}

const VALID_SCOPES: ReadonlySet<string> = new Set(["ws", "notify", "live", "any"]);

function hashTicket(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function normalizeStreamTicketScope(raw: unknown): StreamTicketScope | null {
  if (raw === undefined || raw === null || raw === "") return "any";
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return VALID_SCOPES.has(clean) ? (clean as StreamTicketScope) : null;
}

export function streamEndpointForPath(path: string): StreamTicketEndpoint | null {
  if (path === "/v1/ws") return "ws";
  if (path === "/v1/notify") return "notify";
  if (path === "/v1/assistant/live") return "live";
  return null;
}

export class StreamTicketStore {
  private readonly tickets = new Map<string, StoredStreamTicket>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts?: { now?: () => number; ttlMs?: number; maxEntries?: number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.ttlMs = Math.max(1_000, Math.floor(opts?.ttlMs ?? STREAM_TICKET_TTL_MS));
    this.maxEntries = Math.max(16, Math.floor(opts?.maxEntries ?? MAX_PENDING_STREAM_TICKETS));
  }

  issue(device: Device, scope: StreamTicketScope = "any"): IssuedStreamTicket {
    const nowMs = this.now();
    this.sweepExpired(nowMs);
    while (this.tickets.size >= this.maxEntries) {
      const oldestKey = this.tickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.tickets.delete(oldestKey);
    }
    const ticket = `${STREAM_TICKET_PREFIX}${randomBytes(24).toString("base64url")}`;
    const expiresAt = nowMs + this.ttlMs;
    this.tickets.set(hashTicket(ticket), {
      deviceId: device.id,
      deviceCreatedAt: device.createdAt,
      scope,
      expiresAt,
    });
    return { ticket, expiresAt, ttlMs: this.ttlMs, scope };
  }

  /**
   * Atomically consumes a one-time stream ticket.
   * Rejects expired, replayed, wrong-scope, or revoked-device tickets.
   */
  consume(
    rawTicket: string,
    endpoint: StreamTicketEndpoint,
    getDevice: (id: string) => Device | null,
  ): Device | null {
    const clean = rawTicket.trim();
    if (!clean.startsWith(STREAM_TICKET_PREFIX) || clean.length < STREAM_TICKET_PREFIX.length + 12) {
      return null;
    }
    const key = hashTicket(clean);
    const rec = this.tickets.get(key);
    if (!rec) return null;
    // Atomic single-use deletion before any further validation so replay is impossible.
    this.tickets.delete(key);
    const nowMs = this.now();
    if (rec.expiresAt <= nowMs) return null;
    if (rec.scope !== "any" && rec.scope !== endpoint) return null;
    const live = getDevice(rec.deviceId);
    if (!live || live.createdAt !== rec.deviceCreatedAt) return null;
    if ((endpoint === "notify" || endpoint === "live") && live.kind !== "viewer") return null;
    return live;
  }

  /** Immediately revokes all outstanding stream tickets for a deleted/revoked device. */
  revokeDevice(deviceId: string): number {
    let removed = 0;
    for (const [key, rec] of this.tickets.entries()) {
      if (rec.deviceId === deviceId) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    this.sweepExpired(this.now());
    return this.tickets.size;
  }

  private sweepExpired(nowMs: number): void {
    for (const [key, rec] of this.tickets.entries()) {
      if (rec.expiresAt <= nowMs) this.tickets.delete(key);
    }
  }
}

/** Parses `Sec-WebSocket-Protocol` tokens cleanly from an incoming upgrade request. */
export function parseWsSubprotocols(req: IncomingMessage): string[] {
  const raw = req.headers["sec-websocket-protocol"];
  const joined = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  if (!joined) return [];
  return joined
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Extracts a `herdr-ticket.<ticket>` or `herdr-auth.<token>` credential from `Sec-WebSocket-Protocol`.
 * Ticket credentials take precedence over raw device token subprotocols.
 */
export function extractWsSubprotocolCredential(req: IncomingMessage): WsSubprotocolCredential | null {
  const protocols = parseWsSubprotocols(req);
  let fallbackAuth: WsSubprotocolCredential | null = null;
  for (const proto of protocols) {
    if (proto.startsWith(WS_SUBPROTOCOL_TICKET_PREFIX)) {
      const value = proto.slice(WS_SUBPROTOCOL_TICKET_PREFIX.length).trim();
      if (value) return { kind: "ticket", value };
    } else if (!fallbackAuth && proto.startsWith(WS_SUBPROTOCOL_AUTH_PREFIX)) {
      const value = proto.slice(WS_SUBPROTOCOL_AUTH_PREFIX.length).trim();
      if (value) fallbackAuth = { kind: "auth", value };
    }
  }
  return fallbackAuth;
}

/**
 * `ws` `handleProtocols` hook: selects `"herdr-pocket-v1"` (or another non-secret subprotocol)
 * so credential subprotocols are never echoed back in HTTP 101 response headers.
 */
export function selectWsSubprotocol(protocols: Set<string>): string | false {
  if (protocols.has(WS_SUBPROTOCOL_PRIMARY)) return WS_SUBPROTOCOL_PRIMARY;
  for (const proto of protocols) {
    if (
      !proto.startsWith(WS_SUBPROTOCOL_AUTH_PREFIX) &&
      !proto.startsWith(WS_SUBPROTOCOL_TICKET_PREFIX)
    ) {
      return proto;
    }
  }
  // Single-protocol callers that omitted `herdr-pocket-v1` still require a valid RFC 6455 echo
  // in Chromium/WebKit; avoid echoing long-lived `herdr-auth.` if `herdr-ticket.` exists.
  for (const proto of protocols) {
    if (proto.startsWith(WS_SUBPROTOCOL_TICKET_PREFIX)) return proto;
  }
  const first = protocols.values().next().value;
  return typeof first === "string" ? first : false;
}

/** Redacts `token=` and `ticket=` query parameters from a URL string prior to logging. */
export function redactUrlCredentials(rawUrl: string): string {
  return rawUrl.replace(/([?&](?:token|ticket|key|api_key|apikey|secret|password)=)[^&\s"']+/gi, "$1***");
}

/** Handles `POST /v1/auth/stream-ticket` using Bearer-only device auth. */
export async function handleStreamTicketRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: {
    authenticateDeviceBearer: (req: IncomingMessage) => Device | null;
    readBody: (req: IncomingMessage, maxBytes: number) => Promise<Buffer | null>;
    tickets: StreamTicketStore;
  },
): Promise<void> {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(body));
  };
  const dev = deps.authenticateDeviceBearer(req);
  if (!dev) {
    send(401, { error: { code: "unauthorized", message: "需要 Authorization: Bearer 设备令牌" } });
    return;
  }
  const rawBody = await deps.readBody(req, 4096);
  if (rawBody === null) {
    send(413, { error: { code: "bad_request", message: "请求体过大" } });
    return;
  }
  let parsed: Record<string, unknown> = {};
  if (rawBody.length > 0) {
    try {
      const v = JSON.parse(rawBody.toString("utf8"));
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
      parsed = v as Record<string, unknown>;
    } catch {
      send(400, { error: { code: "bad_request", message: "需要合法的 JSON 请求体" } });
      return;
    }
  }
  const scope = normalizeStreamTicketScope(parsed.scope);
  if (!scope) {
    send(400, { error: { code: "bad_request", message: "无效的 scope（可选 ws/notify/live/any）" } });
    return;
  }
  if ((scope === "notify" || scope === "live") && dev.kind !== "viewer") {
    send(403, { error: { code: "forbidden", message: "仅手机或桌面 viewer 设备可申请该票据" } });
    return;
  }
  send(200, deps.tickets.issue(dev, scope));
}
