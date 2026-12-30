import {
  phoneTeamDisplayName as teamName, phoneTeamIdentity, samePhoneTeamIdentity, type PhoneTeamContact, type PhoneTeamIdentity,
  type PhoneTeamOverview, type PhoneTeamPage, type PhoneTeamSummary,
} from "@herdr-pocket/protocol";
import { createBotRoomMessageRequestId } from "./botRoomGuards";

export { teamName };
export { mergePhoneTeamPages as mergeTeamPages, rememberPhoneTeamPage as rememberTeamPage,
  restrictPhoneTeamHistory as restrictTeamHistory, type PhoneTeamHistory as TeamHistory } from "@herdr-pocket/protocol";

/** Never accept a page for a different identity, generation, or room, even after an out-of-order refresh. */
export function assertTeamRoom(self: PhoneTeamIdentity, room: PhoneTeamSummary, expected?: string) {
  const others = room.members.filter(member => !samePhoneTeamIdentity(member, self));
  if (!room.roomId || (expected !== undefined && room.roomId !== expected)
    || others.length !== room.members.length - 1 || !others.length
    || (room.kind === "dm" && others.length !== 1)) throw new Error("内部会话已变更");
}

export function teamSummary(self: PhoneTeamIdentity, room: PhoneTeamSummary, mainName: string, roster: readonly PhoneTeamContact[]) {
  assertTeamRoom(self, room);
  const peer = room.kind === "dm" ? room.members.find(member => !samePhoneTeamIdentity(member, self)) : undefined;
  return peer ? { ...room, name: teamName(peer, roster, mainName) } : room;
}

export function checkedTeamOverview(self: PhoneTeamIdentity, data: PhoneTeamOverview) {
  if (!samePhoneTeamIdentity(self, data.self)) throw new Error("手机身份已变更");
  for (const room of data.rooms) assertTeamRoom(self, room);
  return data;
}

export function checkedTeamPage(self: PhoneTeamIdentity, page: PhoneTeamPage, expected?: string) {
  assertTeamRoom(self, page.room, expected);
  if (page.messages.some(message => message.roomId !== page.room.roomId)) throw new Error("内部会话已变更");
  return page;
}

export function teamKey(workspace: string, self: PhoneTeamIdentity, roomId: string) {
  return JSON.stringify(["phone-team", workspace, phoneTeamIdentity(self), roomId]);
}

export interface TeamDraft { text: string; requestId: string }

/** In-memory only. A failed request retains its deduplication key; a late receipt can't erase a revised draft. */
export class TeamDrafts {
  private drafts = new Map<string, TeamDraft>();
  read(key: string) { return this.drafts.get(key); }
  change(key: string, text: string) {
    if (!text) { this.drafts.delete(key); return; }
    if (this.drafts.get(key)?.text !== text) this.drafts.set(key, { text, requestId: createBotRoomMessageRequestId("internal") });
  }
  confirm(key: string, draft: TeamDraft) {
    if (this.drafts.get(key) !== draft) return false;
    this.drafts.delete(key);
    return true;
  }
}
