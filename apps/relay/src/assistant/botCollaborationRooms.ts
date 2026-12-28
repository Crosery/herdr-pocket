import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { botModelToChat, type BotHandoffRecord, type BotRoomMessage, type BotRoomRecord } from "@herdr-pocket/protocol";
import { conflict } from "./botCollaborationProfile.ts";

// A relay DB has exactly one owner. Its paired viewer devices and administrator
// authenticate against that relay, never against an actor label sent by a client.
const OWNER_KEY = "bot_room_owner";
export const USER_ORIGIN = "@viewer"; // Not a valid project id. Only authenticated room posts may use it.
export const ROOM_OWNER = "(SELECT value FROM project_bot_meta WHERE key='" + OWNER_KEY + "')";
export const DIRECT_ROOM = `(r.kind='direct' AND r.owner_scope=${ROOM_OWNER}
  AND EXISTS (SELECT 1 FROM project_bots b WHERE b.project_id=r.direct_bot_id AND b.generation=r.bot_generation)
  AND EXISTS (SELECT 1 FROM bot_room_members m WHERE m.room_id=r.room_id AND m.bot_id=r.direct_bot_id)
  AND NOT EXISTS (SELECT 1 FROM bot_room_members m WHERE m.room_id=r.room_id AND m.bot_id<>r.direct_bot_id))`;
export const VISIBLE_ROOM = "(r.kind='group' OR " + DIRECT_ROOM + ")";
export const VISIBLE_HANDOFF = `(h.room_id IS NULL OR EXISTS (SELECT 1 FROM bot_rooms r
  WHERE r.room_id=h.room_id AND ${VISIBLE_ROOM}))`;
export const PUBLIC_HANDOFF = `(h.room_id IS NULL OR EXISTS (SELECT 1 FROM bot_rooms r
  WHERE r.room_id=h.room_id AND r.kind='group'))`;

/** Additive migration; never guess a direct room from the old name or membership. Called inside BEGIN IMMEDIATE. */
export function installRoomSchema(db: DatabaseSync): void {
  db.prepare("INSERT OR IGNORE INTO project_bot_meta(key,value) VALUES(?,?)").run(OWNER_KEY, randomUUID());
  const columns = new Set(db.prepare("PRAGMA table_info(bot_rooms)").all().map(r => r.name));
  const add = (column: string, type: string) => {
    if (!columns.has(column)) db.exec("ALTER TABLE bot_rooms ADD COLUMN " + column + " " + type);
  };
  add("owner_scope", "TEXT");
  add("direct_bot_id", "TEXT");
  add("bot_generation", "TEXT");
  add("run_revision", "INTEGER NOT NULL DEFAULT 0");
  add("kind", `TEXT NOT NULL DEFAULT 'group' CHECK (
    (kind='group' AND owner_scope IS NULL AND direct_bot_id IS NULL AND bot_generation IS NULL)
    OR (kind='direct' AND mode='lead' AND lead=direct_bot_id
      AND COALESCE(length(trim(owner_scope)),0)>0 AND COALESCE(length(trim(bot_generation)),0)>0
      AND COALESCE(length(trim(direct_bot_id)),0)>0))`);
  // Empty topic is the original direct conversation, including all pre-upgrade rows.
  if (!columns.has("topic_id")) {
    add("topic_id", "TEXT NOT NULL DEFAULT '' CHECK (kind='direct' OR topic_id='')");
    db.exec("DROP INDEX IF EXISTS bot_room_direct_identity");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS bot_room_direct_identity
      ON bot_rooms(owner_scope,direct_bot_id,bot_generation,topic_id) WHERE kind='direct';
    CREATE INDEX IF NOT EXISTS bot_room_completed_history
      ON bot_handoffs(room_id,target,sequence DESC) WHERE status='answered';
    CREATE TRIGGER IF NOT EXISTS bot_direct_member BEFORE INSERT ON bot_room_members
      WHEN EXISTS(SELECT 1 FROM bot_rooms r WHERE r.room_id=NEW.room_id AND r.kind='direct' AND r.direct_bot_id<>NEW.bot_id)
      BEGIN SELECT RAISE(ABORT, 'invalid direct member'); END;
    CREATE TRIGGER IF NOT EXISTS bot_direct_member_change BEFORE UPDATE ON bot_room_members
      WHEN EXISTS(SELECT 1 FROM bot_rooms r WHERE r.room_id IN (OLD.room_id,NEW.room_id) AND r.kind='direct')
      BEGIN SELECT RAISE(ABORT, 'immutable direct membership'); END;
    CREATE TRIGGER IF NOT EXISTS bot_direct_writer BEFORE INSERT ON bot_handoffs
      WHEN EXISTS(SELECT 1 FROM bot_rooms r WHERE r.room_id=NEW.room_id AND r.kind='direct')
      BEGIN
        SELECT RAISE(ABORT, 'direct room busy') WHERE EXISTS (
          SELECT 1 FROM bot_handoffs h WHERE h.room_id=NEW.room_id AND h.status IN ('queued','running'));
        SELECT RAISE(ABORT, 'invalid direct turn') WHERE NOT EXISTS (
          SELECT 1 FROM bot_rooms r JOIN bot_room_messages q ON q.room_id=r.room_id AND q.sequence=NEW.sequence
          WHERE r.room_id=NEW.room_id AND ${DIRECT_ROOM} AND NEW.target=r.direct_bot_id
            AND NEW.sender='${USER_ORIGIN}' AND NEW.status='queued' AND NEW.sequence=r.sequence AND NEW.sequence>r.stopped
            AND q.request_id IS NOT NULL AND json_extract(q.data,'$.role')='user'
            AND json_extract(q.data,'$.runId')=NEW.run_id AND json_extract(q.data,'$.text')=json_extract(NEW.data,'$.text'));
      END;
    CREATE TRIGGER IF NOT EXISTS bot_room_run_created AFTER INSERT ON bot_handoffs
      WHEN NEW.room_id IS NOT NULL
      BEGIN UPDATE bot_rooms SET run_revision=run_revision+1 WHERE room_id=NEW.room_id; END;
    CREATE TRIGGER IF NOT EXISTS bot_room_run_changed AFTER UPDATE OF status ON bot_handoffs
      WHEN NEW.room_id IS NOT NULL AND OLD.status<>NEW.status
      BEGIN UPDATE bot_rooms SET run_revision=run_revision+1,updated_at=json_extract(NEW.data,'$.updatedAt')
        WHERE room_id=NEW.room_id; END;
  `);
}

// Use the same projection for lists, create-or-get and message pages.
export const ROOM_QUERY = `SELECT r.*,
  p.name AS direct_name, p.collaboration_json AS direct_execution,
  (SELECT json_group_array(m.bot_id ORDER BY m.rowid) FROM bot_room_members m WHERE m.room_id=r.room_id) AS members,
  EXISTS(SELECT 1 FROM bot_handoffs h WHERE h.room_id=r.room_id AND h.status IN ('queued','running')) AS busy
  FROM bot_rooms r LEFT JOIN project_bots p ON p.project_id=r.direct_bot_id AND p.generation=r.bot_generation`;

export function readRoom(row: Record<string, unknown>): BotRoomRecord {
  return {
    roomId: String(row.room_id), name: String(row.direct_name ?? row.name),
    replyMode: row.mode as BotRoomRecord["replyMode"], leadBotId: String(row.lead),
    ...(row.kind === "direct" ? {
      kind: "direct", directBotId: String(row.direct_bot_id),
      chatModel: botModelToChat(JSON.parse(String(row.direct_execution ?? "{}"))),
      ...(row.topic_id ? { topicName: String(row.name) } : {}),
    } : { kind: "group" }),
    runRevision: Number(row.run_revision), memberBotIds: JSON.parse(String(row.members)), busy: Boolean(row.busy),
    sequence: Number(row.sequence), stoppedThroughSequence: Number(row.stopped),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

const REASONS = {
  failed: "未收到有效回复，请检查模型后重试。",
  stopped: "本次回复已停止。需要继续时，请重新发送。",
  unverified: "服务中断，无法确认本次回复，未自动重发。请先核对记录。",
} as const;

/** Never expose a transport exception, provider payload or secret in a receipt. */
export function directReceipt(run: BotHandoffRecord, question: BotRoomMessage) {
  const { runId, status: runStatus, toBotId: botId, roomId } = run;
  if (!roomId || question.roomId !== roomId || question.role !== "user" || question.runId !== runId
    || question.sequence !== run.sequence || question.text !== run.text) conflict("直聊请求已失效");
  const links = { roomId, botId, runId, replyToMessageId: question.messageId };
  if (runStatus === "answered") {
    if (!run.answer?.trim()) conflict("没有可用的答复");
    return { ...links, role: "bot" as const, runStatus, text: run.answer, incidentKey: run.incidentKey };
  }
  if (runStatus === "queued" || runStatus === "running") return;
  const failureReason = REASONS[runStatus];
  return { ...links, role: "system" as const, runStatus, text: failureReason, failureReason };
}
