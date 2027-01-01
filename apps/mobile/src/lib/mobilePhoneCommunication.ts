import type {
  PhoneTeamSummary, PhoneTeamMessage, SocialPhoneAccount, SocialPhoneActivityEvent, SocialPhoneThread,
} from "@herdr-pocket/protocol";
import type { MobilePhonePartnerThread } from "./mobilePhoneSkins.ts";

export interface CommunicationInput {
  assistantName: string;
  assistantId: string;
  generationUid?: string;
  teamRooms?: readonly PhoneTeamSummary[];
  teamMessagesByRoom?: ReadonlyMap<string, readonly PhoneTeamMessage[]>;
  recentActivity?: readonly SocialPhoneActivityEvent[];
  remoteSocialThreads?: readonly SocialPhoneThread[];
  remoteAccounts?: readonly SocialPhoneAccount[];
  partnerThreads?: readonly MobilePhonePartnerThread[];
}

export interface CommunicationEntry {
  id: string;
  at: number;
  title: string;
  status: string;
  source: string;
  detail: string;
  target: { kind: "thread"; id: string } | { kind: "team"; id: string };
}

const phases = {
  reading: "读取消息", drafting: "起草回复", pending_approval: "请求确认",
  sending: "尝试发送", sent: "已发送", failed: "发送失败", unverified: "送达未核实",
} as const;

/** A matching role or platform alone does not identify the account. */
export function boundAccount(
  input: Pick<CommunicationInput, "assistantId" | "remoteAccounts">, thread: SocialPhoneThread,
  purpose: "activity" | "history" = "activity",
): SocialPhoneAccount | undefined {
  if (!thread.id || !thread.bindingId || !thread.roomId || thread.assistantId !== input.assistantId) return;
  const accounts = input.remoteAccounts?.filter(a =>
    (a.bindingId || a.id) === thread.bindingId || (!!thread.connectorId && a.connectorId === thread.connectorId));
  const match = accounts?.[0];
  if (!match || accounts?.length !== 1 || match.assistantId !== input.assistantId ||
      !match.connectorId || match.channel !== thread.channel ||
      (match.bindingId || match.id) !== thread.bindingId ||
      (thread.connectorId && match.connectorId !== thread.connectorId) ||
      match.ownerPaired === false) return;
  // A project phone always has a real, explicitly assigned binding.
  if (input.assistantId !== "main" && !match.bindingId) return;
  // A transport outage is not a new owner. Keep the current snapshot readable
  // without admitting a revoked, unpaired or ambiguous account to live actions.
  if (purpose === "history" && ["paused", "expired", "failed"].includes(match.liveState)) return match;
  if (!match.enabled || !["connected", "connecting", "reconnecting"].includes(match.liveState)) return;
  return match;
}

function socialRows(input: CommunicationInput, push: (entry: CommunicationEntry) => void) {
  const byId = new Map<string, SocialPhoneThread | null>();
  for (const t of input.remoteSocialThreads ?? []) byId.set(t.id, byId.has(t.id) ? null : t);
  const ops = new Map<string, SocialPhoneActivityEvent>();
  for (const event of input.recentActivity ?? []) {
    if (event.assistantId !== input.assistantId || !event.opId || !Number.isSafeInteger(event.seq) ||
        byId.get(event.threadId)?.channel !== event.channel) continue;
    const key = JSON.stringify([event.threadId, event.opId]);
    const prev = ops.get(key);
    if (!prev || event.seq > prev.seq) ops.set(key, event);
  }
  for (const t of byId.values()) {
    if (!t) continue;
    const account = boundAccount(input, t);
    if (!account) continue;
    const target = { kind: "thread", id: t.id } as const;
    const source = [account.channelLabel, account.botName, t.title].filter(Boolean).join(" · ");
    const messages = t.messages ?? [];
    if (!messages.length && t.snippet?.trim()) push({
      id: "summary:" + t.id, target, at: t.lastMessageAt, title: t.title,
      source: [account.channelLabel, account.botName].filter(Boolean).join(" · "),
      status: "会话摘要", detail: t.snippet.trim(),
    });
    const replies = new Set<string>();
    for (const m of messages) {
      if (!m.id || m.threadId !== t.id || m.assistantId !== input.assistantId ||
          m.channel !== t.channel || m.bindingId !== t.bindingId || m.roomId !== t.roomId) continue;
      const detail = m.text?.trim() || (m.attachments?.length ? "附件 × " + m.attachments.length : "");
      if (!detail) continue;
      const incoming = m.senderKind === "external";
      if (!incoming && m.deliveryState) {
        if (m.replyToMessageId) replies.add(JSON.stringify([JSON.stringify([t.id, m.replyToMessageId]), m.deliveryState]));
        replies.add(JSON.stringify([JSON.stringify([t.id, m.externalMessageId || m.id]), m.deliveryState]));
        if (m.externalMessageId) replies.add(JSON.stringify([JSON.stringify([t.id, m.id]), m.deliveryState]));
      }
      const status = incoming ? "收到消息" : m.deliveryState === "failed" ? "发送失败" :
        m.deliveryState === "unverified" ? "送达未核实" : m.deliveryState === "sent" ? "已发送" : "回复";
      push({
        id: JSON.stringify(["social", t.id, m.externalMessageId || m.id]), target,
        at: m.createdAt, source, status, detail,
        title: incoming ? m.senderName || t.title :
          m.senderKind === "owner_takeover" ? "我 · 机主代发" : input.assistantName,
      });
    }
    for (const op of ops.values()) {
      if (op.threadId !== t.id || !phases[op.phase]) continue;
      // Relay turnIds bind a response to the exact originating external
      // message. Nearby timestamps alone cannot identify a delivery.
      if (op.turnId && replies.has(JSON.stringify([op.turnId, op.phase]))) continue;
      push({
        id: JSON.stringify(["activity", t.id, op.opId]), target, at: op.ts,
        source, status: "处理记录", title: input.assistantName, detail: phases[op.phase],
      });
    }
  }
}

function authorizedRoom(room: PhoneTeamSummary, input: CommunicationInput) {
  const members = room.members;
  return !!room.roomId && room.sequence > 0 && members.length > 1 &&
    new Set(members.map(m => m.id)).size === members.length &&
    members.some(m => m.id === input.assistantId && m.enabled &&
      m.generationUid === (input.assistantId === "main" ? undefined : input.generationUid));
}

function internalRows(input: CommunicationInput, push: (entry: CommunicationEntry) => void) {
  for (const room of input.teamRooms ?? []) {
    if (!authorizedRoom(room, input)) continue;
    const target = { kind: "team", id: room.roomId } as const;
    const title = room.kind === "dm"
      ? room.members.find(m => m.id !== input.assistantId)?.name || "私聊"
      : room.name || "群聊";
    const messages = input.teamMessagesByRoom?.get(room.roomId) ?? [];
    if (room.preview?.trim() && !messages.some(m => m.sequence >= room.sequence)) {
      push({
        id: "team-summary:" + room.roomId, at: room.updatedAt, title,
        source: "助理间沟通", detail: room.preview.trim(), status: "会话摘要", target,
      });
    }
    for (const m of messages) {
      if (!m.id || m.roomId !== room.roomId || !(m.sequence > 0 && m.sequence <= room.sequence) || !m.text?.trim()) continue;
      const sender = room.members.find(member => member.id === m.sender.id &&
        member.generationUid === m.sender.generationUid);
      if (!sender?.enabled) continue;
      push({
        id: JSON.stringify(["team", room.roomId, m.sequence]), at: m.createdAt,
        title: sender.name, source: "助理间沟通 · " + title, detail: m.text.trim(),
        status: m.origin === "owner_takeover" ? "机主代发" : room.kind === "dm" ? "私聊" : "群聊", target,
      });
    }
  }
}

export function communicationActivity<T extends CommunicationInput>(input: T, append: (row: CommunicationEntry & { category: "messages" }) => void) {
  const push = (row: CommunicationEntry) => append({ category: "messages", ...row });
  socialRows(input, push);
  internalRows(input, push);
  if (input.assistantId !== "main") return;
  for (const thread of input.partnerThreads ?? []) {
    if (!thread.roomId || thread.id !== "partner:" + thread.roomId || thread.source !== "partner") continue;
    for (const m of thread.messages ?? []) {
      if (!m.id || !m.verified || !m.text?.trim() || m.source !== "partner" ||
          (m.senderKind !== "partner_peer" && m.senderKind !== "partner_self")) continue;
      push({
        id: JSON.stringify(["partner", thread.id, m.id]), at: m.ts,
        title: m.senderKind === "partner_self" ? "我" : m.senderName || thread.title,
        source: "伙伴 · " + thread.title, status: thread.roomKind === "dm" ? "私聊" : "群聊",
        detail: m.text.trim(), target: { kind: "thread", id: thread.id },
      });
    }
  }
}
