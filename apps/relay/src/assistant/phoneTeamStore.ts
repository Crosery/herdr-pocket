import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PHONE_TEAM_TEXT_LIMIT, PROJECT_BOT_LIMITS, phoneTeamIdentity, phoneTeamPreview, samePhoneTeamIdentity,
  type PhoneTeamBadges, type PhoneTeamCommand, type PhoneTeamContact, type PhoneTeamIdentity, type PhoneTeamMessage,
  type PhoneTeamOverview, type PhoneTeamPage, type PhoneTeamSummary,
} from "@herdr-pocket/protocol";
import { MAX_PROJECT_BOT_BODY_BYTES, botId, conflict, forbidden, invalid, required } from "./botCollaborationProfile.ts";
import { directRequestId } from "./roomContext.ts";
import { MAX_SUBAGENT_TASK_CHARS } from "./subagentEngine.ts";

interface TeamTransactionHost {
  atomic<T>(fn: () => T): T;
  generation(id: string): string | undefined;
}

const main: PhoneTeamContact = { id: "main", name: "主助理", enabled: true };
type Member = PhoneTeamIdentity;
const key = (member: Member) => member.generationUid ?? main.id;
const pairKey = (a: Member, b: Member) => JSON.stringify([key(a), key(b)].sort());
type Stored = { data: string };
function decode(row: unknown): PhoneTeamMessage { return JSON.parse((row as Stored).data); }

export type TeamReceipt =
  | { status: "answered"; answer: string }
  | { status: "failed" | "stopped"; reason: string }
  | { status: "pending" };

export interface TeamQuestion {
  target: PhoneTeamContact;
  turnKey: string;
  requestKey: string;
  matterId: string;
  text: string;
}

function exactFields(input: unknown, allowed: string[]): asserts input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k))) {
    invalid("请求包含无效字段");
  }
}

export function teamText(value: unknown, limit = PHONE_TEAM_TEXT_LIMIT) {
  const text = required(value, limit);
  if (/[\uD800-\uDFFF]/u.test(text)) invalid("请检查消息内容");
  return text;
}

/** A single append-only log per internal room, with a separate cursor per member.
 * No joins, triggers, events or writes touch owner chats, social accounts, or partner rooms. */
export class PhoneTeamStore {
  private readonly db: DatabaseSync;
  private readonly parent: TeamTransactionHost;
  private readonly now: () => number;
  constructor(db: DatabaseSync, parent: TeamTransactionHost, now: () => number) {
    this.db = db;
    this.parent = parent;
    this.now = now;
  }

  install() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS phone_team_rooms (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, pair_key TEXT UNIQUE,
        operation_key TEXT UNIQUE, signature TEXT, sequence INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS phone_team_members (
        room_id TEXT NOT NULL, assistant_id TEXT NOT NULL, generation TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (room_id, generation)
      );
      CREATE INDEX IF NOT EXISTS phone_team_inbox ON phone_team_members(generation,room_id);
      CREATE TABLE IF NOT EXISTS phone_team_messages (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, sequence INTEGER NOT NULL, sender TEXT NOT NULL,
        request_key TEXT, reply_to TEXT UNIQUE, matter_id TEXT, data TEXT NOT NULL,
        UNIQUE(room_id,sequence), UNIQUE(room_id,sender,request_key)
      );
      CREATE INDEX IF NOT EXISTS phone_team_matter ON phone_team_messages(room_id,matter_id,sequence);
      CREATE TABLE IF NOT EXISTS phone_team_runs (
        question_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, turn_key TEXT NOT NULL,
        target TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT
      );
      CREATE INDEX IF NOT EXISTS phone_team_turn ON phone_team_runs(turn_key);
      CREATE INDEX IF NOT EXISTS phone_team_target ON phone_team_runs(target,status);
      CREATE TRIGGER IF NOT EXISTS phone_team_drop AFTER DELETE ON phone_team_rooms BEGIN
        DELETE FROM phone_team_runs WHERE room_id=OLD.id;
        DELETE FROM phone_team_messages WHERE room_id=OLD.id;
        DELETE FROM phone_team_members WHERE room_id=OLD.id;
      END;
    `);
  }

  private roster(): Map<string, PhoneTeamContact> {
    const members = new Map<string, PhoneTeamContact>([[main.id, main]]);
    const rows = this.db.prepare(`SELECT project_id,name,generation,
      json_extract(collaboration_json,'$.specialty') AS specialty,
      json_extract(collaboration_json,'$.avatarId') AS avatar,
      json_extract(collaboration_json,'$.enabled') AS enabled
      FROM project_bots WHERE generation IS NOT NULL AND project_id<>? ORDER BY project_id`).all(main.id);
    for (const row of rows) {
      const id = String(row.project_id);
      members.set(id, {
        id, name: String(row.name), generationUid: String(row.generation), enabled: row.enabled !== 0,
        ...(row.specialty ? { specialty: String(row.specialty) } : {}), ...(row.avatar ? { avatarId: String(row.avatar) } : {}),
      });
    }
    return members;
  }

  private resolve(input: Member, roster: Map<string, PhoneTeamContact>) {
    exactFields(input, ["id", "generationUid"]);
    const found = roster.get(botId(input.id));
    if (!found || !samePhoneTeamIdentity(input, found)) conflict("助理已变更，请刷新通讯录");
    return found;
  }

  private contacts(self: Member, roster: Map<string, PhoneTeamContact>) {
    return [...roster.values()].filter(peer => peer.id !== self.id && (self.id === main.id || peer.id === main.id));
  }

  private direct(self: PhoneTeamContact, peer: PhoneTeamContact) {
    if (self.id === peer.id || (self.id !== main.id && peer.id !== main.id)) forbidden("只能联系自己的通讯录成员");
    const pair = pairKey(self, peer);
    const existing = this.db.prepare("SELECT id FROM phone_team_rooms WHERE pair_key=?").get(pair);
    return existing ? String(existing.id) : this.create([self, peer], "", pair);
  }

  private create(members: Member[], name: string, pair: string | null, operation: string | null = null, signature: string | null = null) {
    const roomId = randomUUID();
    this.db.prepare("INSERT INTO phone_team_rooms(id,name,pair_key,operation_key,signature,updated_at) VALUES(?,?,?,?,?,?)")
      .run(roomId, name, pair, operation, signature, this.now());
    const add = this.db.prepare("INSERT INTO phone_team_members(room_id,assistant_id,generation) VALUES(?,?,?)");
    for (const member of members) add.run(roomId, member.id, key(member));
    return roomId;
  }

  private group(self: Member, input: Extract<PhoneTeamCommand, { action: "group" }>, roster: Map<string, PhoneTeamContact>) {
    exactFields(input, ["action", "name", "members", "requestId"]);
    if (self.id !== main.id) forbidden("请由主助理发起内部群聊");
    if (!Array.isArray(input.members) || input.members.length < 2 || input.members.length > PROJECT_BOT_LIMITS.maxBots) {
      invalid("请再选择至少两位助理");
    }
    const members = input.members.map(m => this.resolve(m, roster));
    const ids = new Set(members.map(key));
    if (ids.size !== members.length || ids.has(key(self))) invalid("群成员不能重复");
    const name = teamText(input.name, PROJECT_BOT_LIMITS.maxNameChars);
    const operation = JSON.stringify([key(self), directRequestId(input.requestId)]);
    const signature = JSON.stringify([name, [...ids].sort()]);
    const old = this.db.prepare("SELECT id,signature FROM phone_team_rooms WHERE operation_key=?").get(operation);
    if (old && old.signature !== signature) conflict("建群请求已变更，请重新发起");
    return old ? String(old.id) : this.create([self, ...members], name, null, operation, signature);
  }

  private summary(self: Member, roomId: string, roster: Map<string, PhoneTeamContact>): PhoneTeamSummary {
    const row = this.db.prepare(`SELECT r.name,r.pair_key,r.sequence,r.updated_at,
      (SELECT count(*) FROM phone_team_messages m WHERE m.room_id=r.id AND m.sequence>me.seen AND m.sender<>me.generation) AS unread,
      (SELECT data FROM phone_team_messages m WHERE m.room_id=r.id AND m.sequence=r.sequence) AS preview
      FROM phone_team_rooms r JOIN phone_team_members me ON me.room_id=r.id
      WHERE r.id=? AND me.generation=? AND me.assistant_id=?`).get(roomId, key(self), self.id);
    if (!row) forbidden("当前助理不在此会话中");
    const members = this.db.prepare("SELECT assistant_id,generation FROM phone_team_members WHERE room_id=? ORDER BY rowid")
      .all(roomId).map(m => {
        const member = roster.get(String(m.assistant_id));
        if (!member || key(member) !== m.generation) conflict("会话成员已变更");
        return member;
      });
    const peer = row.pair_key && members.find(m => m.id !== self.id) || undefined;
    const last = row.preview ? decode({ data: row.preview }) : undefined;
    return {
      roomId, kind: peer ? "dm" : "group", name: peer?.name ?? String(row.name), members,
      ...(peer?.avatarId ? { avatarId: peer.avatarId } : {}), updatedAt: Number(row.updated_at),
      sequence: Number(row.sequence), unread: Number(row.unread),
      preview: phoneTeamPreview(last, !peer),
    };
  }

  contactsForMain() {
    return this.contacts(main, this.roster());
  }

  badges(input: Member): PhoneTeamBadges {
    const self = this.resolve(input, this.roster());
    return { self: phoneTeamIdentity(self), unreadById: this.unreadById() };
  }

  private unreadById() {
    const unread = this.db.prepare(`SELECT member.assistant_id, count(*) AS count
      FROM phone_team_members member JOIN phone_team_messages msg
      ON msg.room_id=member.room_id AND msg.sequence>member.seen AND msg.sender<>member.generation
      GROUP BY member.assistant_id`).all();
    return Object.fromEntries(unread.map(row => [String(row.assistant_id), Number(row.count)]));
  }

  overview(input: Member): PhoneTeamOverview {
    const roster = this.roster();
    const self = this.resolve(input, roster);
    const rows = this.db.prepare(`SELECT room_id FROM phone_team_members me JOIN phone_team_rooms r ON r.id=me.room_id
      WHERE me.generation=? AND me.assistant_id=? ORDER BY r.updated_at DESC, r.rowid DESC`).all(key(self), self.id);
    return {
      unreadById: this.unreadById(),
      self: phoneTeamIdentity(self), contacts: this.contacts(self, roster),
      rooms: rows.map(row => this.summary(self, String(row.room_id), roster)),
    };
  }

  page(input: Member, id: string, before?: number): PhoneTeamPage {
    const roster = this.roster();
    const self = this.resolve(input, roster);
    const roomId = required(id);
    const room = this.summary(self, roomId, roster);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) invalid("消息序号无效");
    const rows = this.db.prepare("SELECT data FROM phone_team_messages WHERE room_id=? AND sequence<? ORDER BY sequence DESC")
      .iterate(roomId, before ?? Number.MAX_SAFE_INTEGER);
    const messages: PhoneTeamMessage[] = [];
    let bytes = 0;
    for (const row of rows) {
      bytes += Buffer.byteLength(String(row.data));
      if (messages.length && (bytes > MAX_PROJECT_BOT_BODY_BYTES || messages.length >= PROJECT_BOT_LIMITS.maxHandoverMessages)) {
        return { room, before: messages.at(-1)!.sequence, messages: messages.reverse() };
      }
      messages.push(decode(row));
    }
    return { room, messages: messages.reverse() };
  }

  private append(sender: PhoneTeamContact, roomId: string, origin: PhoneTeamMessage["origin"], text: string,
    request: string | null, matterId?: string, replyTo?: string): PhoneTeamMessage {
    const createdAt = this.now();
    const updated = this.db.prepare(`UPDATE phone_team_rooms SET sequence=sequence+1,updated_at=? WHERE id=?
      AND EXISTS (SELECT 1 FROM phone_team_members WHERE room_id=? AND generation=?) RETURNING sequence`)
      .get(createdAt, roomId, roomId, key(sender));
    if (!updated) forbidden("当前助理不在此会话中");
    const message: PhoneTeamMessage = {
      id: randomUUID(), roomId, sequence: Number(updated.sequence), sender, origin, text, createdAt,
      ...(matterId ? { matterId } : {}), ...(replyTo ? { replyTo } : {}),
    };
    this.db.prepare(`INSERT INTO phone_team_messages(id,room_id,sequence,sender,request_key,matter_id,reply_to,data)
      VALUES(?,?,?,?,?,?,?,?)`).run(message.id, roomId, message.sequence, key(sender), request, matterId ?? null, replyTo ?? null, JSON.stringify(message));
    return message;
  }

  private previous(self: Member, roomId: string, request: string) {
    const row = this.db.prepare("SELECT data FROM phone_team_messages WHERE room_id=? AND sender=? AND request_key=?")
      .get(roomId, key(self), request);
    return row && decode(row);
  }

  command(input: Member, command: PhoneTeamCommand): PhoneTeamPage {
    return this.parent.atomic(() => {
      const roster = this.roster();
      const self = this.resolve(input, roster);
      switch (command.action) {
        case "direct": {
          exactFields(command, ["action", "peer"]);
          return this.page(input, this.direct(self, this.resolve(command.peer, roster)));
        }
        case "group":
          return this.page(input, this.group(self, command, roster));
        case "takeover": {
          exactFields(command, ["action", "roomId", "text", "requestId"]);
          const roomId = required(command.roomId);
          const request = "owner:" + directRequestId(command.requestId);
          const text = teamText(command.text);
          const old = this.previous(self, roomId, request);
          if (old && old.text !== text) conflict("此请求已发送其他内容");
          if (!old) this.append(self, roomId, "owner_takeover", text, request);
          return this.page(input, roomId);
        }
        case "read": {
          exactFields(command, ["action", "roomId", "through"]);
          const roomId = required(command.roomId);
          const { through } = command;
          const room = this.summary(self, roomId, roster);
          if (!Number.isSafeInteger(through) || through < 0 || through > room.sequence) invalid("已读位置无效");
          this.db.prepare("UPDATE phone_team_members SET seen=max(seen,?) WHERE room_id=? AND generation=?")
            .run(through, roomId, key(self));
          return this.page(input, roomId);
        }
        default: invalid("不支持此内部通讯操作");
      }
    });
  }

  /** Only the trusted main-assistant tool gets this projection, never a thread dump or human takeover text. */
  history(target: PhoneTeamIdentity, matterId: string) {
    const contact = this.resolve(target, this.roster());
    const rows = this.db.prepare(`SELECT q.data AS question, a.data AS answer
      FROM phone_team_rooms room JOIN phone_team_messages q ON q.room_id=room.id
      JOIN phone_team_messages a ON a.reply_to=q.id AND a.room_id=q.room_id AND a.matter_id=q.matter_id
      WHERE room.pair_key=? AND q.matter_id=? ORDER BY q.sequence DESC LIMIT ?`)
      .iterate(pairKey(main, contact), matterId, PROJECT_BOT_LIMITS.maxHandoverMessages);
    const messages: { direction: "outgoing" | "incoming"; text: string }[] = [];
    let remaining = MAX_SUBAGENT_TASK_CHARS;
    for (const row of rows) {
      const question = decode({ data: row.question });
      const answer = decode({ data: row.answer });
      if (question.origin !== "assistant" || answer.origin !== "assistant"
        || !samePhoneTeamIdentity(question.sender, main) || !samePhoneTeamIdentity(answer.sender, contact)) continue;
      if ((remaining -= question.text.length + answer.text.length) < 0 && messages.length) break;
      messages.unshift({ direction: "outgoing", text: question.text }, { direction: "incoming", text: answer.text });
    }
    return messages;
  }

  assertTurnTarget(turnKey: string, target: PhoneTeamIdentity) {
    const prior = this.db.prepare("SELECT target FROM phone_team_runs WHERE turn_key=? LIMIT 1").get(turnKey);
    if (prior && prior.target !== key(target)) forbidden("本次只能咨询一位专项助理");
  }

  /** Must be called inside the same write transaction as the model budget reservation. */
  claim(q: TeamQuestion) {
    const target = this.resolve(phoneTeamIdentity(q.target), this.roster());
    if (!target.enabled) forbidden("这位助理已停用");
    this.assertTurnTarget(q.turnKey, target);
    const roomId = this.direct(main, target);
    const previous = this.previous(main, roomId, q.requestKey);
    if (previous) return { question: previous, duplicate: true };
    const question = this.append(main, roomId, "assistant", q.text, q.requestKey, q.matterId);
    this.db.prepare("INSERT INTO phone_team_runs(question_id,room_id,turn_key,target) VALUES(?,?,?,?)")
      .run(question.id, roomId, q.turnKey, key(target));
    return { question, duplicate: false };
  }

  receipt(questionId: string): TeamReceipt {
    const row = this.db.prepare(`SELECT r.status,r.reason,m.data FROM phone_team_runs r
      LEFT JOIN phone_team_messages m ON m.reply_to=r.question_id WHERE r.question_id=?`).get(questionId);
    if (row?.status === "answered" && row.data) return { status: "answered", answer: decode(row).text };
    if (row?.status === "pending") return { status: "pending" };
    return { status: row?.status === "failed" ? "failed" : "stopped", reason: String(row?.reason || "本次咨询已停止") };
  }

  settle(question: PhoneTeamMessage, peer: Member, result: Exclude<TeamReceipt, { status: "pending" }>) {
    return this.parent.atomic(() => {
      const changed = this.db.prepare(`UPDATE phone_team_runs SET status=?,reason=?
        WHERE question_id=? AND target=? AND status='pending'`)
        .run(result.status, result.status === "answered" ? null : result.reason, question.id, key(peer));
      if (changed.changes && result.status === "answered") {
        const sender = this.resolve(peer, this.roster());
        this.append(sender, question.roomId, "assistant", result.answer, null, question.matterId, question.id);
      }
      return this.receipt(question.id);
    });
  }

  fence(id?: string) {
    if (id === undefined) {
      this.db.prepare("UPDATE phone_team_runs SET status='stopped',reason=? WHERE status='pending'")
        .run("服务中断，尚未收到回复，未自动重试");
    } else {
      this.db.prepare("UPDATE phone_team_runs SET status='stopped' WHERE status='pending' AND target=(SELECT generation FROM project_bots WHERE project_id=?)").run(id);
    }
  }

  remove(id: string) {
    const generation = this.parent.generation(id);
    if (!generation) return;
    const rooms = this.db.prepare("SELECT room_id FROM phone_team_members WHERE generation=?").all(generation);
    this.db.prepare("DELETE FROM phone_team_members WHERE generation=?").run(generation);
    for (const row of rooms) {
      this.db.prepare(`DELETE FROM phone_team_rooms WHERE id=? AND
        (pair_key IS NOT NULL OR (SELECT count(*) FROM phone_team_members WHERE room_id=?)<2)`).run(row.room_id!, row.room_id!);
    }
  }
}
