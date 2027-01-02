import type { IncomingMessage } from "node:http";
import type { AssistantItem, Device } from "@herdr-pocket/protocol";
import { extractBearerToken } from "../httpAuth.ts";
import { hashToken } from "../store.ts";
import { registerImageChat } from "./imageChat.ts";
import { registerPluginChat } from "./pluginChatSetup.ts";
import { parseProjectRequest } from "./projectChatIntent.ts";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";

type ChatServices = Parameters<typeof registerPluginChat>[0];

/** Only this authenticated inbound HTTP request can grant one live user item authority.
 * Object identity and the token generation are not serialized, echoed or sent to any model. */
export interface ProjectAuthority {
  actor: string;
  digest: string;
  text: string;
  canWriteWithoutReview: boolean;
  current: () => boolean;
}
interface VerifiedOwnerSession {
  actor: string;
  text: string;
  expires: number;
  current: () => boolean;
}
interface IdKeyedTicket {
  authority: ProjectAuthority;
  expires: number;
}
const MAX_ID_INDEXED_SESSIONS = 256;
const tickets = new WeakMap<AssistantItem, ProjectAuthority>();
const ticketsById = new Map<string, IdKeyedTicket>();
const verifiedOwnerSessions = new WeakMap<AssistantItem, VerifiedOwnerSession>();
const verifiedOwnerSessionsById = new Map<string, VerifiedOwnerSession>();
const CHAT_BODY_KEYS = new Set(["text", "sourceDevice", "images", "attachments", "busyMode", "busyMessageMode", "channel", "saveHash", "clientMessageId"]);

function pruneById<T extends { expires: number }>(map: Map<string, T>, nowMs: number): void {
  for (const [k, v] of map) {
    if (v.expires <= nowMs) map.delete(k);
  }
  while (map.size > MAX_ID_INDEXED_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function registerDirectChat(
  services: ChatServices & { onRejected?: (info: { reason: string; unknownKeys?: string[] }) => void },
  req: IncomingMessage, auth: Device | "admin", body: Record<string, unknown>, item: AssistantItem,
): void {
  const isViewer = auth !== "admin" && auth.kind === "viewer";
  const unknownKeys = Object.keys(body).filter((key) => !CHAT_BODY_KEYS.has(key)).sort();
  if (unknownKeys.length > 0) {
    if (isViewer) services.onRejected?.({ reason: "unknown_body_keys", unknownKeys: unknownKeys.slice(0, 16) });
    return;
  }
  const expectedText = typeof body.text === "string" ? body.text.trim() : "";
  if (item.text !== expectedText || item.role !== "user" || item.via !== "text" ||
      item.origin?.channel !== "app" || item.origin.chatType !== "dm" || item.origin.direction !== "inbound" ||
      (body.channel !== undefined && body.channel !== "main")) {
    if (isViewer) services.onRejected?.({ reason: "item_or_channel_mismatch" });
    return;
  }
  const nowMs = Date.now();
  const expires = nowMs + ASSISTANT_ACTION_TTL_MS;
  if (auth === "admin") {
    const text = item.text;
    const session: VerifiedOwnerSession = { actor: "admin", text, expires, current: () => Date.now() < expires && text === item.text };
    verifiedOwnerSessions.set(item, session);
    pruneById(verifiedOwnerSessionsById, nowMs);
    verifiedOwnerSessionsById.set(item.id, session);
    return;
  }
  if (auth.kind !== "viewer") return;
  if (item.sourceDevice?.viewerDeviceId !== auth.id) {
    services.onRejected?.({ reason: "source_device_mismatch" });
    return;
  }
  const bearer = extractBearerToken(req);
  if (!bearer) {
    services.onRejected?.({ reason: "missing_bearer_token" });
    return;
  }
  const digest = hashToken(bearer);
  const actor = auth.id, createdAt = auth.createdAt, text = item.text;
  const isCurrentSession = () => Date.now() < expires && text === item.text && services.store.matchesViewerSession(actor, createdAt, digest);
  // Every authenticated paired viewer DM carries verifiable owner authority regardless of exact phrasing or queue transit.
  const session: VerifiedOwnerSession = { actor, text, expires, current: isCurrentSession };
  verifiedOwnerSessions.set(item, session);
  pruneById(verifiedOwnerSessionsById, nowMs);
  verifiedOwnerSessionsById.set(item.id, session);
  if (registerImageChat(services, auth, digest, item)) return;
  if (!parseProjectRequest(item.text, true)) return registerPluginChat(services, auth, digest, item);
  const authority: ProjectAuthority = {
    actor, digest, text, canWriteWithoutReview: services.assistant.settings().confirm === "never",
    current: isCurrentSession,
  };
  tickets.set(item, authority);
  pruneById(ticketsById, nowMs);
  ticketsById.set(item.id, { authority, expires });
}

function lookupVerifiedSession(item: AssistantItem | undefined): VerifiedOwnerSession | undefined {
  if (!item) return undefined;
  const direct = verifiedOwnerSessions.get(item);
  if (direct) return direct;
  const byId = verifiedOwnerSessionsById.get(item.id);
  if (!byId) return undefined;
  if (byId.expires <= Date.now() || byId.text !== item.text) {
    verifiedOwnerSessionsById.delete(item.id);
    return undefined;
  }
  return byId;
}

export function isVerifiedOwnerDirectItem(item: AssistantItem | undefined): boolean {
  return Boolean(lookupVerifiedSession(item)?.current());
}

export function getVerifiedOwnerActor(item: AssistantItem | undefined): string | undefined {
  const session = lookupVerifiedSession(item);
  return session?.current() ? session.actor : undefined;
}

export function consumeProjectTicket(item: AssistantItem): ProjectAuthority | undefined {
  const direct = tickets.get(item);
  tickets.delete(item);
  const byId = ticketsById.get(item.id);
  ticketsById.delete(item.id);
  const authority = direct ?? (byId && byId.expires > Date.now() && byId.authority.text === item.text ? byId.authority : undefined);
  return authority?.current() ? authority : undefined;
}
