import { samePhoneTeamIdentity, type PhoneTeamIdentity, type PhoneTeamSummary, type TeaDecryptedMessage, type TeaRoomSummary } from "@herdr-pocket/protocol";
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
  | { kind: "team"; room: PhoneTeamSummary }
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
  const binding = thread.bindingId?.trim();
  const connector = thread.connectorId?.trim();
  if (!binding && !connector) return matches.length === 1 ? matches[0] : undefined;
  const same = connector ? matches.filter(a => (a.connectorId ?? a.id) === connector) : [];

  // A distinct binding is authoritative. A legacy mirror has only one identifier,
  // carried in both fields; it can still address a bound account by that binding.
  if (binding) {
    const exact = matches.filter(a => a.bindingId === binding);
    if (exact.length) {
      if (exact.length !== 1) return;
      const account = exact[0]!;
      if (!connector || account.connectorId === connector) return account;
      if (same.length) return same.includes(account) ? account : undefined;
      return connector === binding || !account.connectorId ? account : undefined;
    }
  }
  // Never fall through a revoked binding to another bound account on the same connector.
  const legacy = binding ? matches.filter(a => !a.bindingId && (a.id === binding || a.connectorId === binding)) : [];
  if (!connector) return legacy.length === 1 ? legacy[0] : undefined;
  if (same.length !== 1 || (binding && same[0]!.bindingId)) return;
  if (legacy.length && (legacy.length !== 1 || legacy[0] !== same[0])) return;
  return same[0];
}

export function mergePhoneInbox(
  filter: InboxFilter, threads: readonly AssistantPhoneThread[], partners: PartnerInbox | null, briefs: readonly Brief[],
  rooms: readonly PhoneTeamSummary[] = [], self?: PhoneTeamIdentity,
): InboxRow[] {
  const rows: InboxRow[] = [];
  if (self && (filter === "all" || filter === "team")) {
    for (const room of rooms) {
      if (!room.members.some(m => samePhoneTeamIdentity(m, self))) continue;
      rows.push({ kind: "team", key: "team:" + room.roomId, at: room.updatedAt, room });
    }
  }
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
