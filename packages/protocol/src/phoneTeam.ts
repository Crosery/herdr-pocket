import { PROJECT_BOT_LIMITS } from "./projectBot.ts";
import { BOT_ROOMS_API_PREFIX, BOT_MENTION_CONTEXT_AFTER, BOT_MENTION_CONTEXT_BEFORE } from "./botCollaboration.ts";

/** Internal-only, authenticated relay path. Not a user BotRoom, connector, or public partner address. */
export const PHONE_TEAM_PATH = BOT_ROOMS_API_PREFIX + "/phone-team";
export const PHONE_TEAM_TEXT_LIMIT = BOT_MENTION_CONTEXT_BEFORE + BOT_MENTION_CONTEXT_AFTER;

/** Only the main assistant omits generationUid. A public project id is never a write precondition by itself. */
export interface PhoneTeamIdentity {
  id: string;
  generationUid?: string;
}

export interface PhoneTeamContact extends PhoneTeamIdentity {
  name: string;
  specialty?: string;
  avatarId?: string;
  enabled: boolean;
}

export interface PhoneTeamSummary {
  roomId: string;
  kind: "dm" | "group";
  name: string;
  avatarId?: string;
  members: PhoneTeamContact[];
  updatedAt: number;
  sequence: number;
  unread: number;
  preview: string;
}

export interface PhoneTeamMessage {
  id: string;
  roomId: string;
  sequence: number;
  sender: PhoneTeamContact;
  origin: "assistant" | "owner_takeover";
  text: string;
  createdAt: number;
  replyTo?: string;
  /** Opaque, room-local work item. Never contains an external account, conversation, topic or message id. */
  matterId?: string;
}

/** Keep takeover attribution visible even before a room is opened. */
export function phoneTeamPreview(last: PhoneTeamMessage | undefined, group: boolean): string {
  if (!last) return "";
  const actor = group ? last.sender.name + "：" : "";
  const byHand = last.origin === "owner_takeover" ? "机主代发 · " : "";
  return actor + byHand + [...last.text].slice(0, PROJECT_BOT_LIMITS.maxNameChars).join("");
}

export interface PhoneTeamBadges {
  self: PhoneTeamIdentity;
  /** Badge counts only. Other phones' rooms and message contents are never included. */
  unreadById: Record<string, number>;
}

export interface PhoneTeamOverview extends PhoneTeamBadges {
  contacts: PhoneTeamContact[];
  rooms: PhoneTeamSummary[];
}

export interface PhoneTeamPage {
  room: PhoneTeamSummary;
  messages: PhoneTeamMessage[];
  before?: number;
}

/** A paired viewer can take over a phone. Assistant-authored messages are server-only. */
export type PhoneTeamCommand =
  | { action: "direct"; peer: PhoneTeamIdentity }
  | { action: "group"; name: string; members: PhoneTeamIdentity[]; requestId: string }
  | { action: "takeover"; roomId: string; text: string; requestId: string }
  | { action: "read"; roomId: string; through: number };

export function samePhoneTeamIdentity(a: PhoneTeamIdentity, b: PhoneTeamIdentity): boolean {
  return a.id === b.id && a.generationUid === b.generationUid;
}

export function phoneTeamIdentity({ id, generationUid }: PhoneTeamIdentity): PhoneTeamIdentity {
  return generationUid === undefined ? { id } : { id, generationUid };
}

/** Legacy social accounts, public partner rooms and user ChatUI topics are deliberately not addressable. */
export function phoneTeamBadgePath(self: PhoneTeamIdentity): string {
  return phoneTeamPath(self) + "&badges=1";
}

export function phoneTeamPath(self: PhoneTeamIdentity, roomId?: string, before?: number): string {
  const params = new URLSearchParams({ assistantId: self.id });
  if (self.generationUid !== undefined) params.set("generationUid", self.generationUid);
  if (roomId !== undefined) params.set("roomId", roomId);
  if (before !== undefined) params.set("before", String(before));
  return PHONE_TEAM_PATH + "?" + params.toString();
}

type Label = Pick<PhoneTeamContact, "id" | "name">;
/** A display name or portrait is never an address. Disambiguate identical names with the public local id. */
export function phoneTeamDisplayName(contact: Label, roster: readonly Label[], mainName?: string) {
  const name = contact.id === "main" && mainName ? mainName : contact.name;
  const normalized = (s: string) => s.trim().normalize("NFKC").toLocaleLowerCase();
  return roster.some(member => member.id !== contact.id &&
    normalized(member.id === "main" && mainName ? mainName : member.name) === normalized(name))
    ? name + " · " + contact.id : name;
}

/** Merge overlapping windows without inventing text or replacing a newer read cursor with an old one. */
export function mergePhoneTeamPages(previous: PhoneTeamPage | undefined, next: PhoneTeamPage): PhoneTeamPage {
  if (!previous || previous.room.roomId !== next.room.roomId) return next;
  const messages = new Map<number, PhoneTeamMessage>();
  for (const m of [...previous.messages, ...next.messages]) messages.set(m.sequence, m);
  const ordered = [...messages.values()].sort((a, b) => a.sequence - b.sequence);
  const room = next.room.sequence > previous.room.sequence ||
    (next.room.sequence === previous.room.sequence && next.room.unread <= previous.room.unread) ? next.room : previous.room;
  // If a long background pause created a gap, page back from the newest contiguous window.
  let from = ordered.length - 1;
  while (from > 0 && ordered[from - 1]!.sequence + 1 === ordered[from]!.sequence) from--;
  const first = ordered[from]?.sequence;
  return { room, messages: ordered.slice(Math.max(0, from)), ...(first && first > 1 ? { before: first } : {}) };
}

export type PhoneTeamHistory = ReadonlyMap<string, readonly PhoneTeamMessage[]>;

/** The feed only consumes pages already fetched for an open room or its receipt.
 * Bound the total retained window, not the number of events per room. */
export function rememberPhoneTeamPage(history: PhoneTeamHistory | undefined, page: PhoneTeamPage): PhoneTeamHistory {
  const id = page.room.roomId;
  const joined = new Map<number, PhoneTeamMessage>();
  for (const list of [history?.get(id) ?? [], page.messages]) {
    for (const m of list) if (m.roomId === id) joined.set(m.sequence, m);
  }
  const next = new Map<string, readonly PhoneTeamMessage[]>();
  let remaining: number = PROJECT_BOT_LIMITS.maxItemsPerProject;
  const keep = (key: string, messages: readonly PhoneTeamMessage[]) => {
    if (remaining && messages.length) {
      const retained = messages.length > remaining ? messages.slice(-remaining) : messages;
      next.set(key, retained);
      remaining -= retained.length;
    }
  };
  keep(id, [...joined.values()].sort((a, b) => a.sequence - b.sequence));
  for (const [other, messages] of history ?? []) if (other !== id) keep(other, messages);
  return next;
}

export function restrictPhoneTeamHistory(history: PhoneTeamHistory | undefined, rooms: readonly PhoneTeamSummary[]) {
  if (!history?.size) return history;
  const limits = new Map(rooms.map(r => [r.roomId, r.sequence]));
  let next: Map<string, readonly PhoneTeamMessage[]> | undefined;
  for (const [id, messages] of history) {
    // A room disappearing or its sequence decreasing invalidates the old address.
    if ((limits.get(id) ?? 0) < (messages.at(-1)?.sequence ?? 1)) (next ??= new Map(history)).delete(id);
  }
  return next ?? history;
}
