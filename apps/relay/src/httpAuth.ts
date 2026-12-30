/**
 * Relay HTTP & WebSocket Authentication Guards (Shift Left Layer 1).
 *
 * Security invariants encoded in types:
 * 1. `AuthContext` separates `{ kind: "admin", source: "bearer" }` from device tokens:
 *    `adminToken` is physically parsed ONLY from `Authorization: Bearer <token>` and
 *    is NEVER accepted via URL query `?token=`.
 * 2. Mutating global Tea Federation configuration (`PUT /v1/tea/federation/config`)
 *    is restricted strictly to `admin` (Bearer-only) or the primary/first-paired
 *    owner viewer device.
 */
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Device } from "@herdr-pocket/protocol";

import {
  extractWsSubprotocolCredential,
  type StreamTicketEndpoint,
} from "./streamTickets.ts";

const BEARER_PREFIX = "Bearer ";

export type AuthContext =
  | { readonly kind: "admin"; readonly source: "bearer" }
  | {
      readonly kind: "device";
      readonly device: Device;
      readonly source: "bearer" | "subprotocol" | "ticket" | "query";
    }
  | { readonly kind: "none" };

export interface AuthenticateRequestDeps {
  readonly adminToken?: string;
  readonly deviceByToken: (token: string) => Device | null;
  readonly consumeStreamTicket?: (ticket: string, endpoint: StreamTicketEndpoint) => Device | null;
  readonly streamEndpoint?: StreamTicketEndpoint;
}

/** Constant-time string comparison for bearer tokens and secrets. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Extracts a Bearer token strictly from the `Authorization` header.
 * Returns `null` when no Bearer header is present, or the trimmed token string
 * (possibly empty) when a Bearer header is present.
 */
export function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string" || !raw.startsWith(BEARER_PREFIX)) {
    return null;
  }
  return raw.slice(BEARER_PREFIX.length).trim();
}

/**
 * Authenticates an admin caller strictly from `Authorization: Bearer <adminToken>`.
 * Never inspects URL query parameters.
 */
export function authenticateAdminBearerOnly(
  req: IncomingMessage,
  adminToken?: string,
): { readonly kind: "admin"; readonly source: "bearer" } | null {
  if (!adminToken) return null;
  const bearer = extractBearerToken(req);
  if (!bearer) return null;
  return safeEqual(bearer, adminToken) ? { kind: "admin", source: "bearer" } : null;
}

/**
 * Authenticates a paired device strictly from `Authorization: Bearer <deviceToken>`.
 * Never accepts `adminToken`, URL query `?token=`, or subprotocols.
 */
export function authenticateDeviceBearerOnly(
  req: IncomingMessage,
  deviceByToken: (token: string) => Device | null,
): Device | null {
  const bearer = extractBearerToken(req);
  if (!bearer) return null;
  return deviceByToken(bearer);
}

/**
 * Authenticates an incoming HTTP or WebSocket upgrade request:
 * 1. `Authorization: Bearer <token>` (checks `adminToken` first, then `deviceByToken`; never falls back).
 * 2. `Sec-WebSocket-Protocol` (`herdr-ticket.<ticket>` or `herdr-auth.<deviceToken>`; device-only).
 * 3. URL query `?ticket=<hst_...>` (short-lived single-use stream ticket; device-only).
 * 4. Legacy URL query `?token=<hp_...>` (backward compatibility only; NEVER accepted for `adminToken`).
 */
export function authenticateRequest(
  req: IncomingMessage,
  url: URL,
  deps: AuthenticateRequestDeps,
): AuthContext {
  const bearer = extractBearerToken(req);
  if (bearer !== null) {
    if (!bearer) return { kind: "none" };
    if (deps.adminToken && safeEqual(bearer, deps.adminToken)) {
      return { kind: "admin", source: "bearer" };
    }
    const device = deps.deviceByToken(bearer);
    return device ? { kind: "device", device, source: "bearer" } : { kind: "none" };
  }

  const subCred = extractWsSubprotocolCredential(req);
  if (subCred) {
    if (subCred.kind === "ticket") {
      if (deps.streamEndpoint && deps.consumeStreamTicket) {
        const device = deps.consumeStreamTicket(subCred.value, deps.streamEndpoint);
        if (device) return { kind: "device", device, source: "ticket" };
      }
      return { kind: "none" };
    }
    const device = deps.deviceByToken(subCred.value);
    return device ? { kind: "device", device, source: "subprotocol" } : { kind: "none" };
  }

  const queryTicket = url.searchParams.get("ticket")?.trim() ?? "";
  if (queryTicket) {
    if (deps.streamEndpoint && deps.consumeStreamTicket) {
      const device = deps.consumeStreamTicket(queryTicket, deps.streamEndpoint);
      if (device) return { kind: "device", device, source: "ticket" };
    }
    return { kind: "none" };
  }

  const queryToken = url.searchParams.get("token")?.trim() ?? "";
  if (!queryToken) return { kind: "none" };
  const device = deps.deviceByToken(queryToken);
  return device ? { kind: "device", device, source: "query" } : { kind: "none" };
}

/** Adapts `AuthContext` into Relay's `Device | "admin" | null` shape. */
export function toLegacyAuth(ctx: AuthContext): Device | "admin" | null {
  if (ctx.kind === "admin") return "admin";
  if (ctx.kind === "device") return ctx.device;
  return null;
}

/** A second auth check after awaiting a request body must bind the original principal. */
export function sameViewer(auth: Device | "admin", current: Device | "admin" | null): boolean {
  if (!current) return false;
  if (auth === "admin" || current === "admin") return current === auth;
  return auth.kind === "viewer" && current.kind === "viewer" &&
    current.id === auth.id && current.createdAt === auth.createdAt;
}

/**
 * Authorizes mutation of global cross-Relay federation config (`PUT /v1/tea/federation/config`).
 * Permitted ONLY for Bearer-authenticated `admin` or the primary/first-paired viewer device.
 */
export function canMutateTeaFederationConfig(
  auth: AuthContext | Device | "admin" | null,
  primaryViewerId: string | null,
): boolean {
  if (!auth) return false;
  if (auth === "admin") return true;
  if ("source" in auth) {
    if (auth.kind === "admin") return true;
    if (auth.kind === "device") {
      return auth.device.kind === "viewer" && Boolean(primaryViewerId && auth.device.id === primaryViewerId);
    }
    return false;
  }
  return auth.kind === "viewer" && Boolean(primaryViewerId && auth.id === primaryViewerId);
}

/** Default maximum JSON request body accepted by Relay HTTP routes (64 KiB). */
export const DEFAULT_MAX_HTTP_JSON_BODY = 64 * 1024;

/** Reads the whole HTTP body, or returns `null` once it exceeds `max` bytes. */
export async function readHttpBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Parses a bounded JSON object body from an HTTP request, returning `null` if invalid or oversized. */
export async function readHttpJson(
  req: IncomingMessage,
  max = DEFAULT_MAX_HTTP_JSON_BODY,
): Promise<Record<string, unknown> | null> {
  const buf = await readHttpBody(req, max);
  if (!buf || buf.length === 0) return null;
  try {
    const v = JSON.parse(buf.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
