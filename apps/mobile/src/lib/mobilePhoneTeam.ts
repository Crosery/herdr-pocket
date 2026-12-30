import {
  phoneTeamDisplayName as mobileSeatName, phoneTeamIdentity, phoneTeamPath, samePhoneTeamIdentity,
  type PhoneTeamCommand, type PhoneTeamContact, type PhoneTeamIdentity, type PhoneTeamOverview,
  type PhoneTeamPage, type PhoneTeamSummary, type SocialPhoneAssistantIdentity, type SocialPhoneAccount, type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { boundAccount } from "./mobilePhoneCommunication";
import type { MobilePhoneInboxEntry } from "./mobilePhoneSources";
import { createMobileBotRoomMessageRequestId, ROOM_TIMEOUT_MS } from "./mobilePhoneTeamRequest";

export interface MobilePhoneSeat extends PhoneTeamIdentity {
  name: string;
  role: string;
  /** Project overview alone is a seat, never a capability to open a mailbox. */
  authorized: boolean;
  soulSummary?: string;
  memorySummary?: string;
}
type Project = { bot: { projectId: string; name: string; soulSummary?: string; memorySummary?: string } };
export function phoneSeats(mainName: string, projects: readonly Project[], identities: readonly SocialPhoneAssistantIdentity[]) {
  const counts = new Map<string, number>();
  for (const a of identities) counts.set(a.id, (counts.get(a.id) ?? 0) + 1);
  const main = identities.find(a => a.id === "main" && a.kind === "main");
  const seats: MobilePhoneSeat[] = [{
    id: "main", name: main?.name || mainName || "小羊", role: "主助理", authorized: Boolean(main && counts.get("main") === 1),
  }];
  const seen = new Set(["main"]);
  for (const a of identities) {
    if (!a.id || a.kind !== "project" || counts.get(a.id) !== 1 || seen.has(a.id.toLowerCase())) continue;
    seen.add(a.id.toLowerCase());
    seats.push({ id: a.id, name: a.name || a.id, role: a.roleLabel || "专项助理",
      generationUid: a.generationUid, authorized: Boolean(a.generationUid?.trim()) });
  }
  // Older snapshots may only have the project overview. Never merge private
  // project summaries onto a newer incarnation just because its id matches.
  if (!identities.length) for (const { bot } of projects) {
    if (!bot?.projectId || seen.has(bot.projectId.toLowerCase())) continue;
    seen.add(bot.projectId.toLowerCase());
    seats.push({ id: bot.projectId, name: bot.name || bot.projectId, role: "专项助理", authorized: false,
      soulSummary: bot.soulSummary, memorySummary: bot.memorySummary });
  }
  return seats;
}

export { mobileSeatName };
export { mergePhoneTeamPages as mergePhoneTeamPage } from "@herdr-pocket/protocol";

/** Only the very same Relay snapshot can bind a project generation to an external account. */
export function mobilePhoneSocialMailbox(
  seat: Pick<MobilePhoneSeat, "id" | "authorized" | "generationUid">, ready: boolean,
  threads: readonly SocialPhoneThread[], accounts?: readonly SocialPhoneAccount[],
) {
  const main = seat.id === "main";
  if (!main && (!ready || !seat.authorized || !seat.generationUid?.trim() || !accounts)) {
    return { remoteSocialThreads: [], remoteAccounts: [] };
  }
  const ids = new Map<string, SocialPhoneThread | null>();
  for (const t of threads) ids.set(t.id, ids.has(t.id) ? null : t);
  const remoteSocialThreads = threads.filter(t => {
    if (!t.id || !ids.get(t.id) || (t.assistantId || "main") !== seat.id) return false;
    if (!main && (!t.connectorId || !boundAccount({ assistantId: seat.id, remoteAccounts: accounts }, t, "history"))) return false;
    const belongs = (m: Pick<SocialPhoneThread["messages"][number], "assistantId" | "bindingId" | "channel" | "threadId" | "roomId">) =>
      m.assistantId === seat.id && m.threadId === t.id && m.channel === t.channel && m.bindingId === t.bindingId && m.roomId === t.roomId;
    return (!t.pendingApproval || belongs(t.pendingApproval)) && (t.messages ?? []).every(belongs);
  });
  return { remoteSocialThreads, remoteAccounts: accounts };
}

export function phoneTeamRoomName(room: PhoneTeamSummary, self: PhoneTeamIdentity, roster: readonly MobilePhoneSeat[],
  rooms: readonly PhoneTeamSummary[] = []) {
  if (room.kind === "group") {
    const peers = rooms.filter(r => r.kind === room.kind && r.name.trim().toLowerCase() === room.name.trim().toLowerCase());
    if (peers.length < 2) return room.name;
    let width = 4;
    while (width < room.roomId.length && peers.some(r => r.roomId !== room.roomId &&
      r.roomId.slice(-width) === room.roomId.slice(-width))) width++;
    return room.name + " · #" + room.roomId.slice(-width);
  }
  const peer = room.members.find(m => !samePhoneTeamIdentity(m, self));
  if (!peer) return room.name;
  return mobileSeatName(roster.find(a => samePhoneTeamIdentity(a, peer)) ?? peer, roster);
}

export type MobileTeamRow = { kind: "team"; id: string; room: PhoneTeamSummary; updatedAt: number };
export function withTeamRows(entries: readonly MobilePhoneInboxEntry[], rooms: readonly PhoneTeamSummary[]) {
  if (!rooms.length) return entries;
  const extra = rooms.filter(r => r.sequence > 0 || r.kind === "group").map((room): MobileTeamRow => ({
    kind: "team", id: "team:" + room.roomId, room, updatedAt: room.updatedAt,
  }));
  return [...entries, ...extra].sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface MobileTeamDraft { text: string; requestId: string }
const noFailures: readonly MobileTeamDraft[] = [];
/** A retry reuses its original request id; an older receipt cannot erase a new edit. */
export class MobilePhoneTeamDrafts {
  private readonly values = new Map<string, MobileTeamDraft>();
  private readonly sending = new Map<string, MobileTeamDraft>();
  private readonly failed = new Map<string, readonly MobileTeamDraft[]>();
  private readonly listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private emit() { for (const fn of this.listeners) fn(); }
  read(key: string) { return this.values.get(key); }
  busy(key: string) { return this.sending.has(key); }
  failures(key: string) { return this.failed.get(key) ?? noFailures; }
  change(key: string, text: string) {
    if (!text) this.values.delete(key);
    else if (this.read(key)?.text !== text) this.values.set(key, { text, requestId: createMobileBotRoomMessageRequestId("team") });
    this.emit();
  }
  begin(key: string, retry?: MobileTeamDraft) {
    if (retry && !this.failures(key).includes(retry)) return;
    const draft = retry ?? this.read(key);
    if (!draft?.text.trim() || this.busy(key)) return;
    this.sending.set(key, draft);
    this.emit();
    return draft;
  }
  finish(key: string, sent: MobileTeamDraft, accepted: boolean) {
    if (this.sending.get(key) !== sent) return;
    this.sending.delete(key);
    if (accepted && this.read(key) === sent) this.values.delete(key);
    const pending = this.failures(key).filter(f => f !== sent);
    if (!accepted) pending.push(sent);
    if (pending.length) this.failed.set(key, pending);
    else this.failed.delete(key);
    this.emit();
  }
  clear() { this.values.clear(); this.sending.clear(); this.failed.clear(); this.emit(); }
}

function changed(): never { throw Object.assign(new Error("助理或会话已变更"), { httpStatus: 409 }); }
function validMember(value: PhoneTeamContact) {
  return !!value?.id && !!value.name && (value.id === "main" ? value.generationUid === undefined : !!value.generationUid?.trim());
}
function checkRoom(self: PhoneTeamIdentity, room: PhoneTeamSummary) {
  if (!room?.roomId || !Array.isArray(room.members) || !room.members.every(validMember)
    || !room.members.some(m => samePhoneTeamIdentity(self, m)) || !room.members.some(m => m.id === "main")
    || new Set(room.members.map(m => m.id)).size !== room.members.length || room.members.length < 2
    || (room.kind !== "group" && (room.kind !== "dm" || room.members.length !== 2))
    || !Number.isSafeInteger(room.sequence) || room.sequence < 0
    || !Number.isSafeInteger(room.unread) || room.unread < 0 || room.unread > room.sequence) changed();
}
export function validateMobileTeamOverview(self: PhoneTeamIdentity, data: PhoneTeamOverview) {
  if (!data?.self || !samePhoneTeamIdentity(self, data.self) || !Array.isArray(data.rooms) || !Array.isArray(data.contacts)
    || !data.unreadById || new Set(data.rooms.map(r => r.roomId)).size !== data.rooms.length
    || new Set(data.contacts.map(c => c.id)).size !== data.contacts.length
    || data.contacts.some(c => !validMember(c) || c.id === self.id || (self.id !== "main" && c.id !== "main"))) changed();
  for (const room of data.rooms) {
    checkRoom(self, room);
    if (room.kind === "dm" && room.members.some(m => !samePhoneTeamIdentity(m, self) &&
      !data.contacts.some(c => samePhoneTeamIdentity(c, m)))) changed();
  }
  return data;
}

export function validateMobileTeamPage(self: PhoneTeamIdentity, page: PhoneTeamPage, target: string | PhoneTeamCommand) {
  const room = page?.room;
  checkRoom(self, room);
  const id = typeof target === "string" ? target : "roomId" in target ? target.roomId : undefined;
  if ((id !== undefined && room.roomId !== id) || !Array.isArray(page.messages)
    || page.messages.some(m => m.roomId !== room.roomId || m.sequence > room.sequence || m.sequence < 1 ||
      !Number.isSafeInteger(m.sequence) || !validMember(m.sender) || !m.id || typeof m.text !== "string" ||
      (room.kind === "dm" && !room.members.some(peer => samePhoneTeamIdentity(peer, m.sender))) ||
      !["assistant","owner_takeover"].includes(m.origin))) changed();
  if (typeof target === "string") return page;
  const includes = (peer: PhoneTeamIdentity) => room.members.some(m => samePhoneTeamIdentity(m, peer));
  if (target.action === "direct" && (room.kind !== "dm" || !includes(target.peer))) changed();
  if (target.action === "group" && (room.kind !== "group" || room.name !== target.name.trim() ||
    room.members.length !== target.members.length + 1 || !target.members.every(includes))) changed();
  if (target.action === "takeover" && !page.messages.some(m =>
    m.origin === "owner_takeover" && m.text === target.text.trim() && samePhoneTeamIdentity(self, m.sender))) changed();
  return page;
}

export function mobileTeamError(error: unknown) {
  switch ((error as { httpStatus?: number })?.httpStatus) {
    case 401: return "设备授权已失效，请重新配对。";
    case 403: case 409: return "助理或会话已变更，请重新同步。";
    case 404: case 405: return "当前中继暂不支持助理内部通讯。";
    case 400: return "请检查助理、成员或消息内容。";
    default: return "暂时无法同步，请检查网络后重试。";
  }
}

export interface MobileTeamExchange {
  server: string;
  self: PhoneTeamIdentity;
  getToken: () => Promise<string | null | undefined>;
  current: () => boolean;
  beforeSend?: () => boolean;
  fetchImpl?: typeof fetch;
}
export type TeamTarget = { roomId: string; before?: number } | PhoneTeamCommand;

function phoneCommand(self: PhoneTeamIdentity, input: PhoneTeamCommand): PhoneTeamCommand {
  const target = (peer: PhoneTeamIdentity) => {
    if (!peer?.id || peer.id === self.id || (self.id !== "main" && peer.id !== "main") ||
      (peer.id === "main" ? peer.generationUid !== undefined : !peer.generationUid?.trim())) changed();
    return phoneTeamIdentity(peer);
  };
  switch (input.action) {
    case "direct": return { action: "direct", peer: target(input.peer) };
    case "group": {
      if (self.id !== "main" || !input.requestId || !input.name.trim() || input.members.length < 2 ||
        new Set(input.members.map(m => m.id)).size !== input.members.length) changed();
      return { action: "group", name: input.name, members: input.members.map(target), requestId: input.requestId };
    }
    case "read":
      if (!input.roomId || !Number.isSafeInteger(input.through) || input.through <= 0) changed();
      return { action: "read", roomId: input.roomId, through: input.through };
    case "takeover":
      if (!input.roomId || !input.text.trim() || !input.requestId) changed();
      return { action: "takeover", roomId: input.roomId, text: input.text, requestId: input.requestId };
    default: return changed();
  }
}

/** The body is an explicit phone command, never a social or owner-chat payload. */
export async function requestMobileTeam(ctx: MobileTeamExchange): Promise<PhoneTeamOverview>;
export async function requestMobileTeam(ctx: MobileTeamExchange, target: TeamTarget): Promise<PhoneTeamPage>;
export async function requestMobileTeam(ctx: MobileTeamExchange, target?: TeamTarget) {
  const { self, current } = ctx;
  const base = ctx.server.trim().replace(/\/+$/, "");
  if (!current() || !base || !/^https?:\/\//i.test(base) || !self.id ||
      (self.id === "main" ? self.generationUid !== undefined : !self.generationUid?.trim())) changed();
  const command = target && "action" in target ? phoneCommand(self, target) : undefined;
  const token = await ctx.getToken();
  if (!current()) changed();
  if (ctx.beforeSend && !ctx.beforeSend()) throw new Error("当前会话已切换");
  if (!token) throw Object.assign(new Error("设备授权已失效"), { httpStatus: 401 });
  const path = target && !("action" in target) ? phoneTeamPath(self, target.roomId, target.before) : phoneTeamPath(self);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ROOM_TIMEOUT_MS);
  try {
    const response = await (ctx.fetchImpl ?? fetch)(base + path, {
      method: command ? "POST" : "GET", headers: { "content-type": "application/json", authorization: "Bearer " + token },
      ...(command ? { body: JSON.stringify(command) } : {}), signal: controller.signal,
    });
    if (!current()) changed();
    if (!response.ok) throw Object.assign(new Error("内部通讯请求未完成"), { httpStatus: response.status });
    const result = await response.json();
    if (!current()) changed();
    return target ? validateMobileTeamPage(self, result, "action" in target ? target : target.roomId)
      : validateMobileTeamOverview(self, result);
  } finally { clearTimeout(timer); }
}

export function mobileTeamKey(server: string | null | undefined, deviceId: string | null | undefined, self: PhoneTeamIdentity) {
  return JSON.stringify([server, deviceId, phoneTeamIdentity(self)]);
}
