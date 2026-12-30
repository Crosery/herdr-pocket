import type { DatabaseSync } from "node:sqlite";
import type { SocialPhoneChannel, SocialPhoneThread, SocialPhoneThreadCursor } from "@herdr-pocket/protocol";
import {
  SocialPhoneStoreError, mapSocialPhoneApprovalRow, mapSocialPhoneMessageRow, mapSocialPhoneThreadRow,
} from "./socialPhoneStoreSchema.ts";

export interface PhoneThreadFilter {
  assistantId?: string;
  channel?: SocialPhoneChannel;
  limit?: number;
  before?: SocialPhoneThreadCursor["before"];
  summary?: boolean;
  /** Server-only, applied before LIMIT so a quarantined id cannot become a cursor. */
  excludedFeishuBindings?: readonly string[];
}
export const PHONE_MESSAGE_PAGE = 120;
const ROOM_PAGE = 200;
type Row = Record<string, unknown>;

/** Migrate the former contiguous unread suffix once. Arrival order is SQLite
 * insertion order: the provider may repeat timestamps or deliver old events. */
export function ensurePhoneUnreadLedger(db: DatabaseSync, recalled: string) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='social_phone_unread'").get()) return;
  db.exec(`CREATE TABLE social_phone_unread (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY (thread_id, message_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_sp_room_page ON social_phone_threads(assistant_id, last_message_at DESC, thread_id DESC);
  CREATE INDEX IF NOT EXISTS idx_sp_all_page ON social_phone_threads(last_message_at DESC, thread_id DESC);`);
  const migrate = db.prepare(`INSERT INTO social_phone_unread (thread_id, message_id)
    SELECT thread_id, id FROM social_phone_messages WHERE thread_id = ? AND sender_kind = 'external'
      AND COALESCE(status_tag, '') != ? ORDER BY rowid DESC LIMIT ?`);
  for (const row of db.prepare("SELECT thread_id, unread_count FROM social_phone_threads WHERE unread_count > 0").all()) {
    migrate.run(String(row.thread_id), recalled, Number(row.unread_count));
  }
}

/** Intersect the ACK with the durable unread set. Overlapping pages and two
 * devices acknowledging the same message cannot debit a different message. */
export function acknowledgePhoneMessages(db: DatabaseSync, threadId: string, visible: readonly string[], now: number) {
  if (!visible.length) return;
  if (visible.length > PHONE_MESSAGE_PAGE || visible.some(id => typeof id !== "string" || !id || id.length > 256)) {
    throw new SocialPhoneStoreError(400, "bad_request", "已读消息范围无效");
  }
  const slots = visible.map(() => "?").join(",");
  const { changes } = db.prepare(`DELETE FROM social_phone_unread WHERE thread_id = ? AND message_id IN (${slots})`)
    .run(threadId, ...visible);
  if (changes) db.prepare(`UPDATE social_phone_threads SET unread_count = MAX(0, unread_count - ?),
    updated_at = MAX(updated_at, ?) WHERE thread_id = ?`).run(changes, now, threadId);
}

export function hydratePhoneRoom(db: DatabaseSync, row: Row, size: number, beforeMessageId?: string): SocialPhoneThread {
  const id = String(row.thread_id);
  const params: Array<number | string> = [id];
  if (beforeMessageId) {
    const anchor = db.prepare("SELECT rowid AS rid, created_at FROM social_phone_messages WHERE thread_id = ? AND id = ?")
      .get(id, beforeMessageId);
    if (!anchor) throw new SocialPhoneStoreError(409, "conflict", "原会话消息已变化，请刷新");
    params.push(Number(anchor.created_at), Number(anchor.rid));
  }
  const rows = db.prepare(`SELECT * FROM social_phone_messages WHERE thread_id = ?
    ${beforeMessageId ? "AND (created_at, rowid) < (?, ?)" : ""}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, size + 1) as Row[];
  const hasEarlier = rows.length > size;
  if (hasEarlier) rows.pop();
  const pending = db.prepare("SELECT * FROM social_phone_approvals WHERE thread_id = ? AND state IN ('pending', 'sending') ORDER BY created_at DESC LIMIT 1").get(id);
  const room = mapSocialPhoneThreadRow(row, rows.reverse().map(mapSocialPhoneMessageRow), pending ? mapSocialPhoneApprovalRow(pending) : undefined);
  if (hasEarlier && rows.length) room.beforeMessageId = String(rows[0]!.id);
  return room;
}

function scope(filter?: PhoneThreadFilter) {
  const terms: string[] = [];
  const args: Array<string | number> = [];
  if (filter?.assistantId) { terms.push("assistant_id = ?"); args.push(filter.assistantId); }
  if (filter?.channel) { terms.push("channel = ?"); args.push(filter.channel); }
  const excluded = filter?.excludedFeishuBindings;
  if (excluded?.length) {
    terms.push(`(channel != 'feishu' OR binding_id NOT IN (${excluded.map(() => "?").join(",")}))`);
    args.push(...excluded);
  }
  if (filter?.before) {
    if (!filter.assistantId || !Number.isSafeInteger(filter.before.at) || !filter.before.id) {
      throw new SocialPhoneStoreError(400, "bad_request", "会话分页位置无效");
    }
    terms.push("(last_message_at, thread_id) < (?, ?)");
    args.push(filter.before.at, filter.before.id);
  }
  return {
    where: terms.length ? "WHERE " + terms.join(" AND ") : "", args,
    limit: Math.max(1, Math.min(filter?.limit ?? ROOM_PAGE, ROOM_PAGE)),
  };
}

export function phoneRooms(db: DatabaseSync, filter?: PhoneThreadFilter): SocialPhoneThread[] {
  const { where, args, limit } = scope(filter);
  const rows = db.prepare(`SELECT * FROM social_phone_threads ${where}
    ORDER BY last_message_at DESC, thread_id DESC LIMIT ?`).all(...args, limit);
  return rows.map(row => hydratePhoneRoom(db, row, filter?.summary ? 1 : PHONE_MESSAGE_PAGE));
}

export function remainingPhoneRooms(db: DatabaseSync, rooms: readonly SocialPhoneThread[], filter?: PhoneThreadFilter) {
  const { where, args, limit } = scope(filter);
  const remaining: SocialPhoneThreadCursor[] = [];
  if (rooms.length < limit) return remaining;
  const counts = db.prepare(`SELECT assistant_id, count(*) AS n FROM social_phone_threads ${where} GROUP BY assistant_id`).all(...args);
  for (const row of counts) {
    const assistantId = String(row.assistant_id);
    const shown = rooms.filter(t => t.assistantId === assistantId);
    if (shown.length >= Number(row.n)) continue;
    const last = shown.at(-1);
    remaining.push({ assistantId, ...(last ? { before: { at: last.lastMessageAt, id: last.id } } : {}) });
  }
  return remaining;
}
