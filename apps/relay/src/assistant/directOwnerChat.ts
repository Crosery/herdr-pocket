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
  current: () => boolean;
}
const tickets = new WeakMap<AssistantItem, ProjectAuthority>();
const verifiedOwnerSessions = new WeakMap<AssistantItem, VerifiedOwnerSession>();
const CHAT_BODY_KEYS = new Set(["text", "sourceDevice", "images", "attachments", "busyMode", "busyMessageMode", "channel", "saveHash", "clientMessageId"]);

export function registerDirectChat(
  services: ChatServices, req: IncomingMessage, auth: Device | "admin", body: Record<string, unknown>, item: AssistantItem,
): void {
  if (auth === "admin" || auth.kind !== "viewer" || typeof body.text !== "string" ||
      item.text !== body.text.trim() || item.role !== "user" || item.via !== "text" ||
      item.sourceDevice?.viewerDeviceId !== auth.id ||
      item.origin?.channel !== "app" || item.origin.chatType !== "dm" || item.origin.direction !== "inbound" ||
      (body.channel !== undefined && body.channel !== "main") || Object.keys(body).some(key => !CHAT_BODY_KEYS.has(key))) return;
  const bearer = extractBearerToken(req);
  if (!bearer) return;
  const digest = hashToken(bearer);
  const actor = auth.id, createdAt = auth.createdAt, text = item.text;
  const expires = Date.now() + ASSISTANT_ACTION_TTL_MS;
  const isCurrentSession = () => Date.now() < expires && text === item.text && services.store.matchesViewerSession(actor, createdAt, digest);
  // Every authenticated paired viewer DM carries verifiable owner authority regardless of exact phrasing.
  verifiedOwnerSessions.set(item, { actor, current: isCurrentSession });
  if (registerImageChat(services, auth, digest, item) || item.attachments?.length) return;
  if (!parseProjectRequest(item.text, true)) return registerPluginChat(services, auth, digest, item);
  tickets.set(item, {
    actor, digest, text, canWriteWithoutReview: services.assistant.settings().confirm === "never",
    current: isCurrentSession,
  });
}

export function isVerifiedOwnerDirectItem(item: AssistantItem | undefined): boolean {
  if (!item) return false;
  return Boolean(verifiedOwnerSessions.get(item)?.current());
}

export function getVerifiedOwnerActor(item: AssistantItem | undefined): string | undefined {
  if (!item) return undefined;
  const session = verifiedOwnerSessions.get(item);
  return session?.current() ? session.actor : undefined;
}

export function consumeProjectTicket(item: AssistantItem): ProjectAuthority | undefined {
  const authority = tickets.get(item);
  tickets.delete(item);
  return authority?.current() ? authority : undefined;
}
