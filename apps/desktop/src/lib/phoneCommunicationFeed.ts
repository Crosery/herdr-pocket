import {
  phoneTeamIdentity, samePhoneTeamIdentity,
  type AssistantItem, type PhoneTeamIdentity, type PhoneTeamMessage, type PhoneTeamSummary,
} from "@herdr-pocket/protocol";
import {
  channelLabelOf, deriveLivePhoneThreadsFromItems, liveStageStatusText, type AssistantPhoneAccount,
  type AssistantPhoneLiveActivity, type AssistantPhoneMessage, type AssistantPhoneThread,
} from "./assistantPhoneTypes";
import { threadAccount, type PartnerInbox } from "./phoneInbox";
import { assistantPhoneRooms } from "./phoneReplyAccess";

export interface CommunicationEvent {
  id: string;
  at?: number;
  title: string;
  /** Full text when cached. A summary is explicitly labelled as such in source. */
  detail: string;
  source: string;
  target?: { kind: "social" | "team" | "partners"; id: string };
  attention?: boolean;
}

export interface CommunicationInput {
  self: PhoneTeamIdentity;
  rooms: readonly PhoneTeamSummary[];
  messagesByRoom?: ReadonlyMap<string, readonly PhoneTeamMessage[]>;
  threads: readonly AssistantPhoneThread[];
  accounts?: readonly AssistantPhoneAccount[];
  partners: PartnerInbox | null;
  traces: readonly AssistantPhoneLiveActivity[];
  items: readonly AssistantItem[];
  ownerName: string;
}

function time(ts?: number) {
  return ts && Number.isFinite(new Date(ts).getTime()) && ts > 0 ? ts : undefined;
}
const key = (...parts: unknown[]) => JSON.stringify(parts);
const label = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" · ");

function socialText(message: AssistantPhoneMessage) {
  const attachments = message.attachments?.map(a => a.kind === "image" ? "[图片]" : "[附件] " + (a.name ?? ""));
  return [message.text, ...(attachments ?? [])].filter(Boolean).join("\n");
}

function socialDirection(message: AssistantPhoneMessage) {
  if (message.senderKind === "external") return "收到";
  const owner = message.senderKind === "owner_takeover";
  const state = message.deliveryState;
  const progress = state === "failed" ? "发送失败" : state === "unverified" ? "待核实" : state === "sending" ? "发送中" : "";
  return label(owner && "机主代发", progress || (!owner && "发出"));
}

/** Older mirrored messages may have kept only HH:mm. Match the exact fallback
 * room and local message id; never display extra items from the owner timeline. */
function mirrorTimes(input: CommunicationInput, rooms: readonly AssistantPhoneThread[]) {
  const times = new Map<string, number>();
  if (input.self.id !== "main" || !rooms.some(r => r.isolationKey && r.messages.some(m => !time(m.createdAt)))) return times;
  const valid = input.items.filter(i => i.origin && time(i.ts));
  for (const room of deriveLivePhoneThreadsFromItems(valid, input.self.id, input.ownerName)) {
    for (const message of room.messages) {
      if (message.createdAt) times.set(key(room.id, message.id), message.createdAt);
    }
  }
  return times;
}

type Add = (event: CommunicationEvent) => void;

function appendSocial(input: CommunicationInput, scope: string, add: Add) {
  const { self, accounts } = input;
  const rooms = assistantPhoneRooms(input.threads, self.id).allThreads.filter(t => {
    // Never stamp an old social thread with the current project's incarnation.
    if (t.assistantGeneration !== self.generationUid || (self.id !== "main" && !self.generationUid)) return false;
    if (!accounts) return true; // Caller supplied a pre-authorized projection.
    const account = threadAccount(t, accounts);
    if (!account?.enabled || account.liveState === "needs_pairing" || account.liveState === "paused") return false;
    // A connector may remain after a binding is revoked. The display filter's
    // connector-only fallback does not authorize the old binding's body.
    const binding = t.bindingId?.trim();
    return binding ? binding === (account.bindingId || account.connectorId || account.id) : !account.bindingId;
  });
  const times = mirrorTimes(input, rooms);
  const byId = new Map(rooms.map(r => [r.id, r]));
  const deliveredTurns = new Set<string>();
  const roomKey = (r: AssistantPhoneThread) =>
    key(scope, r.id, r.channel, r.bindingId, r.bindingVersion, r.connectorId, r.roomId, r.externalThreadId);
  for (const room of rooms) {
    const title = room.title;
    const channel = room.channelLabel || channelLabelOf(room.channel);
    const id = roomKey(room);
    const target = { kind: "social" as const, id: room.id };
    // Iterate from the tail: the last copy of an updated delivery receipt wins.
    for (let i = room.messages.length - 1; i >= 0; i--) {
      const message = room.messages[i]!;
      const detail = socialText(message);
      if (!message.id || !detail.trim()) continue;
      const last = i === room.messages.length - 1;
      const at = time(message.createdAt) ?? times.get(key(room.id, message.id)) ?? (last ? time(room.lastMessageAt) : undefined);
      const external = message.externalMessageId?.trim();
      if (message.senderKind !== "external" && message.deliveryState) {
        if (message.replyToMessageId?.trim()) {
          deliveredTurns.add(JSON.stringify([JSON.stringify([room.id, message.replyToMessageId.trim()]), message.deliveryState]));
        }
        deliveredTurns.add(JSON.stringify([JSON.stringify([room.id, external || message.id]), message.deliveryState]));
        if (external) deliveredTurns.add(JSON.stringify([JSON.stringify([room.id, message.id]), message.deliveryState]));
      }
      add({
        id: key("social", id, external ? "provider" : "local", external || message.id), title, target, detail, at,
        source: label(channel, socialDirection(message), room.chatType !== "dm" && message.senderKind === "external" && message.senderName),
        attention: message.deliveryState === "failed" || message.deliveryState === "unverified" ||
          (last && room.status === "pending_approval"),
      });
    }
    if (!room.messages.length && room.snippet.trim()) {
      add({ id: key("social-summary", id, time(room.lastMessageAt)), target, title, source: label(channel, "摘要"),
        detail: room.snippet, at: time(room.lastMessageAt), attention: room.status === "pending_approval" });
    }
  }

  const newest = new Map<string, AssistantPhoneLiveActivity>();
  for (const trace of input.traces) {
    if (!trace.opId || trace.assistantId !== self.id || !trace.threadId || trace.stage === "idle") continue;
    const room = byId.get(trace.threadId);
    if (!room || (trace.channel && trace.channel !== room.channel)) continue;
    const id = key("action", roomKey(room), trace.opId);
    if ((newest.get(id)?.seq ?? -1) < trace.seq) newest.set(id, trace);
  }
  for (const [id, trace] of newest) {
    const room = byId.get(trace.threadId!)!;
    if (trace.turnId && deliveredTurns.has(JSON.stringify([trace.turnId, trace.stage]))) continue;
    add({
      id, target: { kind: "social", id: room.id }, title: room.title, source: label(room.channelLabel, "动作"),
      detail: liveStageStatusText({ ...trace, threadTitle: undefined }), at: time(trace.updatedAt),
      attention: trace.stage === "failed" || trace.stage === "unverified" || trace.stage === "awaiting_approval",
    });
  }
}

function appendTeam({ self, rooms, messagesByRoom }: CommunicationInput, scope: string, add: Add) {
  for (const room of rooms) {
    if (!room.roomId || !room.sequence || !room.members.some(m => samePhoneTeamIdentity(m, self))) continue;
    const title = room.name;
    const target = { kind: "team" as const, id: room.roomId };
    const group = room.kind === "group";
    const channel = group ? "内部群聊" : "助理私聊";
    const id = (sequence: number) => key("team", scope, room.roomId, sequence);
    let latest = false;
    for (const message of messagesByRoom?.get(room.roomId) ?? []) {
      if (message.roomId !== room.roomId || message.sequence < 1 || message.sequence > room.sequence || !message.text.trim()) continue;
      const own = samePhoneTeamIdentity(self, message.sender);
      const present = room.members.some(m => samePhoneTeamIdentity(m, message.sender));
      if (!group && !present) continue;
      latest ||= message.sequence === room.sequence;
      add({
        id: id(message.sequence), target, title, at: time(message.createdAt), detail: message.text,
        source: label(channel, own ? "发出" : "收到", message.origin === "owner_takeover" && "机主代发",
          group && !own && message.sender.name + (present ? "" : "（已移除）")),
      });
    }
    // Only the newest sequence carries a server preview; never interpolate missing messages.
    if (!latest && room.preview.trim()) {
      add({ id: id(room.sequence), target, title, at: time(room.updatedAt), detail: room.preview, source: label(channel, "摘要") });
    }
  }
}

function appendPartners({ self, partners }: CommunicationInput, scope: string, add: Add) {
  if (self.id !== "main" || !partners?.ready || partners.vaultLocked || !partners.identity) return;
  const me = partners.identity.identityId;
  for (const room of partners.rooms) {
    if (!me || !room.id || !room.members.some(m => m.identityId === me && m.leftAt == null)) continue;
    const group = room.kind === "group";
    const title = room.title || room.members.find(m => m.identityId !== me && m.leftAt == null)?.displayName || "伙伴";
    for (const m of partners.messagesByRoom[room.id] ?? []) {
      if (m.roomId !== room.id || !m.msgId || !m.verified || m.decryptError || !m.text.trim()) continue;
      const own = m.senderIdentityId === me;
      add({
        id: key("partners", scope, me, room.id, m.msgId), target: { kind: "partners", id: room.id }, title,
        source: label(group ? "伙伴群聊" : "伙伴私聊", own ? "发出" : "收到", group && !own && m.senderDisplayName),
        detail: m.text, at: time(m.createdAt),
      });
    }
  }
}

/** No fetching, no read cursors, no retained details. A route stores only an id
 * and resolves it against the new result after a roster or permission change. */
export function communicationEvents(input: CommunicationInput): CommunicationEvent[] {
  const scope = key(phoneTeamIdentity(input.self));
  const events = new Map<string, CommunicationEvent>();
  const add: Add = event => { if (!events.has(event.id)) events.set(event.id, event); };
  appendSocial(input, scope, add);
  appendTeam(input, scope, add);
  appendPartners(input, scope, add);
  return [...events.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}
