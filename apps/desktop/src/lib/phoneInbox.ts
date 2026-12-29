import type { TeaDecryptedMessage, TeaRoomSummary } from "@herdr-pocket/protocol";
import type { AssistantPhoneAccount, AssistantPhoneThread } from "./assistantPhoneTypes";
import type { InboxFilter } from "./phoneNavigation";
import type { UpstreamFeedItem } from "./taskBoardStore";

export type Brief = { source: { id: string; name: string }; item: UpstreamFeedItem };
export function briefKey({ source, item }: Brief) {
  return JSON.stringify([source.id, item.feedId, item.id]);
}

export type InboxRow = { key: string; at?: number } & (
  | { kind: "social"; thread: AssistantPhoneThread }
  | { kind: "partners"; room: TeaRoomSummary; preview: string; avatarId?: string; unread: number }
  | { kind: "updates"; brief: Brief }
);

export interface PartnerInbox {
  rooms: readonly TeaRoomSummary[];
  messagesByRoom: Readonly<Record<string, readonly TeaDecryptedMessage[]>>;
  unreadByRoom: Readonly<Record<string, number>>;
  identity: { identityId: string } | null;
  ready: boolean;
  vaultLocked: boolean;
}

export function threadAccount(thread: AssistantPhoneThread, accounts: readonly AssistantPhoneAccount[]) {
  const matches = accounts.filter(a => a.assistantId === thread.assistantId && a.channel === thread.channel);
  // An opaque account id need not equal the binding. Never guess between two accounts.
  if (thread.bindingId) {
    const exact = matches.filter(a => a.bindingId === thread.bindingId);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    const legacy = matches.filter(a => !a.bindingId && (a.id === thread.bindingId || a.connectorId === thread.bindingId));
    if (legacy.length) return legacy.length === 1 ? legacy[0] : undefined;
  }
  if (thread.connectorId) {
    const same = matches.filter(a => (!thread.bindingId || !a.bindingId) && a.connectorId === thread.connectorId);
    return same.length === 1 ? same[0] : undefined;
  }
  return !thread.bindingId && matches.length === 1 ? matches[0] : undefined;
}

export function mergePhoneInbox(
  filter: InboxFilter, threads: readonly AssistantPhoneThread[], partners: PartnerInbox | null, briefs: readonly Brief[],
): InboxRow[] {
  const rows: InboxRow[] = [];
  if (filter === "all" || filter === "social") {
    for (const thread of threads) {
      rows.push({ kind: "social", key: "thread:" + thread.id, at: thread.lastMessageAt, thread });
    }
  }
  if ((filter === "all" || filter === "partners") && partners?.ready && partners.identity && !partners.vaultLocked) {
    for (const room of partners.rooms) {
      const last = partners.messagesByRoom[room.id]?.at(-1);
      const other = room.members.find(m => !m.leftAt && m.identityId !== partners.identity?.identityId);
      const verified = last?.verified && !last.decryptError;
      const sender = room.kind === "group" && last?.senderDisplayName ? last.senderDisplayName + "：" : "";
      rows.push({
        kind: "partners", key: "room:" + room.id, at: last?.createdAt ?? room.updatedAt, room,
        avatarId: room.kind === "dm" ? other?.avatarId : undefined,
        unread: partners.unreadByRoom[room.id] ?? 0,
        preview: !last ? "还没聊过" : verified ? sender + last.text : "消息待核验",
      });
    }
  }
  if (filter === "all" || filter === "updates") {
    for (const brief of briefs) {
      rows.push({ kind: "updates", key: briefKey(brief), at: brief.item.publishedAt, brief });
    }
  }
  // Preserve provider order on ties and put untimed entries last, without inventing a date.
  return rows.sort((a, b) => a.at === b.at ? 0 : a.at == null ? 1 : b.at == null ? -1 : b.at - a.at);
}
