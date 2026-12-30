import {
  PHONE_TEAM_TEXT_LIMIT, PROJECT_BOT_LIMITS, phoneTeamIdentity, phoneTeamPreview, samePhoneTeamIdentity,
  type PhoneTeamCommand, type PhoneTeamContact, type PhoneTeamIdentity,
  type PhoneTeamBadges, type PhoneTeamMessage, type PhoneTeamOverview, type PhoneTeamPage, type PhoneTeamSummary,
} from "@herdr-pocket/protocol";
import { createBotRoomMessageRequestId } from "./botRoomGuards";

interface LocalRoom {
  id: string; name?: string; members: PhoneTeamContact[]; messages: PhoneTeamMessage[]; updatedAt: number;
  requests: Map<string, string>; read: Map<string, number>;
}
function memberKey(identity: PhoneTeamIdentity) { return JSON.stringify(phoneTeamIdentity(identity)); }

/** Offline, session-local adapter. No built-in contacts, invented replies, external routes or account data. */
export class PhoneTeamDemo {
  private contacts: PhoneTeamContact[] = [];
  private rooms = new Map<string, LocalRoom>();
  private groups = new Map<string, { id: string; signature: string }>();

  setRoster(next: PhoneTeamContact[]) {
    this.contacts = next;
    for (const [id, room] of this.rooms) {
      room.members = room.members.flatMap(m => next.filter(peer => samePhoneTeamIdentity(m, peer)));
      if (room.members.length < 2) this.rooms.delete(id);
    }
  }
  private member(id: PhoneTeamIdentity) {
    const member = this.contacts.find(m => samePhoneTeamIdentity(id, m));
    if (!member) throw new Error("助理已变更");
    return member;
  }
  private room(self: PhoneTeamIdentity, roomId: string) {
    this.member(self);
    const room = this.rooms.get(roomId);
    if (!room?.members.some(m => samePhoneTeamIdentity(m, self))) throw new Error("内部会话不可用");
    return room;
  }
  private summary(self: PhoneTeamIdentity, room: LocalRoom): PhoneTeamSummary {
    const peer = room.members.find(m => !samePhoneTeamIdentity(m, self))!;
    const seen = room.read.get(memberKey(self)) ?? 0;
    const last = room.messages.at(-1);
    return {
      roomId: room.id, kind: room.name ? "group" : "dm", name: room.name ?? peer.name, members: room.members,
      updatedAt: room.updatedAt, sequence: room.messages.length,
      preview: phoneTeamPreview(last, Boolean(room.name)),
      unread: room.messages.filter(m => m.sequence > seen && !samePhoneTeamIdentity(m.sender, self)).length,
    };
  }
  badges(self: PhoneTeamIdentity): PhoneTeamBadges {
    this.member(self);
    const unreadById: Record<string, number> = Object.create(null);
    for (const room of this.rooms.values()) {
      for (const user of room.members) {
        unreadById[user.id] = (unreadById[user.id] ?? 0) + this.summary(user, room).unread;
      }
    }
    return { self, unreadById };
  }
  overview(self: PhoneTeamIdentity): PhoneTeamOverview {
    return {
      ...this.badges(self), contacts: this.contacts.filter(c => c.id !== self.id && (self.id === "main" || c.id === "main")),
      rooms: [...this.rooms.values()].filter(r => r.members.some(m => samePhoneTeamIdentity(m, self)))
        .map(r => this.summary(self, r)).sort((a, b) => b.updatedAt - a.updatedAt),
    };
  }
  page(self: PhoneTeamIdentity, roomId: string): PhoneTeamPage {
    const room = this.room(self, roomId);
    return { room: this.summary(self, room), messages: [...room.messages] };
  }
  command(self: PhoneTeamIdentity, command: PhoneTeamCommand): PhoneTeamPage {
    const sender = this.member(self);
    if (command.action === "direct" || command.action === "group") {
      const direct = command.action === "direct";
      const members = [sender, ...(direct ? [this.member(command.peer)] : command.members.map(m => this.member(m)))];
      const name = direct ? undefined : command.name.trim();
      if (!members.some(m => m.id === "main") || new Set(members.map(memberKey)).size !== members.length ||
        (!direct && (self.id !== "main" || members.length < 3 || !name || name.length > PROJECT_BOT_LIMITS.maxNameChars))) {
        throw new Error("请选择有效的内部成员");
      }
      if (direct) {
        const found = [...this.rooms.values()].find(r => !r.name &&
          members.every(m => r.members.some(member => samePhoneTeamIdentity(m, member))));
        if (found) return this.page(self, found.id);
      }
      const id = createBotRoomMessageRequestId("internal-room");
      if (!direct) {
        const signature = JSON.stringify([name, members.map(memberKey).sort()]);
        const prior = this.groups.get(command.requestId);
        if (prior && signature !== prior.signature) throw new Error("建群请求已变更");
        if (prior) return this.page(self, prior.id);
        this.groups.set(command.requestId, { id, signature });
      }
      this.rooms.set(id, { id, name, members, messages: [], read: new Map(), requests: new Map(), updatedAt: Date.now() });
      return this.page(self, id);
    }
    const room = this.room(self, command.roomId);
    const key = memberKey(self);
    if (command.action === "read") {
      if (!Number.isSafeInteger(command.through) || command.through < 0 || command.through > room.messages.length) throw new Error("消息位置无效");
      room.read.set(key, Math.max(command.through, room.read.get(key) ?? 0));
    } else if (command.action === "takeover") {
      const text = command.text.trim();
      const request = JSON.stringify([key, command.requestId]);
      const old = room.requests.get(request);
      if (!text || text.length > PHONE_TEAM_TEXT_LIMIT || (old && old !== text)) throw new Error("请检查消息内容");
      if (!old) {
        room.requests.set(request, text);
        room.updatedAt = Date.now();
        room.messages.push({
          id: createBotRoomMessageRequestId(room.id), roomId: room.id, sender,
          sequence: room.messages.length + 1, origin: "owner_takeover", text, createdAt: room.updatedAt,
        });
      }
    }
    return this.page(self, room.id);
  }
}
