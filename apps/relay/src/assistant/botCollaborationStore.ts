import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PROJECT_BOT_LIMITS, type BotHandoffRecord, type BotRoomMessage, type BotRoomMessagePage, type BotRoomRecord, type ProjectItemRecord } from "@herdr-pocket/protocol";
import { conflict, missing } from "./botCollaborationProfile.ts";

export interface BotExecution {
  runId: string;
  replyId: string;
  requestId?: string;
  itemId: string;
  projectId: string;
  status: "queued" | "running" | "sent" | "completed" | "failed" | "stopped";
  agentKey?: string;
  jobId?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

function decode<T>(row: unknown): T {
  return JSON.parse((row as { data: string }).data) as T;
}

// Keep the list and detail snapshots identical without doing two more reads per room.
const ROOM_QUERY = `SELECT r.*,
  (SELECT json_group_array(m.bot_id ORDER BY m.rowid) FROM bot_room_members m WHERE m.room_id=r.room_id) AS members,
  EXISTS(SELECT 1 FROM bot_handoffs h WHERE h.room_id=r.room_id AND h.status IN ('queued','running')) AS busy
  FROM bot_rooms r`;

function readRoom(r: Record<string, unknown>): BotRoomRecord {
  return {
    roomId: String(r.room_id), name: String(r.name), replyMode: r.mode as BotRoomRecord["replyMode"], leadBotId: String(r.lead),
    memberBotIds: JSON.parse(String(r.members)), busy: Boolean(r.busy),
    sequence: Number(r.sequence), stoppedThroughSequence: Number(r.stopped),
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

export class BotCollaborationStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number) {
    this.db = db;
    this.now = now;
    this.atomic(() => {
      const columns = new Set(db.prepare("PRAGMA table_info(project_bots)").all().map(r => r.name));
      if (!columns.has("collaboration_json")) db.exec("ALTER TABLE project_bots ADD COLUMN collaboration_json TEXT NOT NULL DEFAULT '{}'");
      if (!columns.has("generation")) db.exec("ALTER TABLE project_bots ADD COLUMN generation TEXT");
      // An id and even created_at may be reused. Fence async work with a unique incarnation instead.
      for (const row of db.prepare("SELECT project_id FROM project_bots WHERE generation IS NULL").all()) {
        db.prepare("UPDATE project_bots SET generation=? WHERE project_id=?").run(randomUUID(), String(row.project_id));
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_rooms (
          room_id TEXT PRIMARY KEY, name TEXT NOT NULL, lead TEXT NOT NULL, mode TEXT NOT NULL,
          sequence INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS bot_room_members (
          room_id TEXT NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY(room_id,bot_id)
        );
        CREATE TABLE IF NOT EXISTS bot_room_messages (
          room_id TEXT NOT NULL, sequence INTEGER NOT NULL, request_id TEXT, data TEXT NOT NULL,
          PRIMARY KEY(room_id,sequence), UNIQUE(room_id,request_id)
        );
        CREATE TABLE IF NOT EXISTS bot_handoffs (
          run_id TEXT PRIMARY KEY, request_id TEXT UNIQUE, room_id TEXT, sequence INTEGER NOT NULL,
          sender TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bot_handoff_room ON bot_handoffs(room_id,sequence);
        CREATE INDEX IF NOT EXISTS bot_room_activity ON bot_handoffs(room_id,status);
        CREATE INDEX IF NOT EXISTS bot_handoff_status ON bot_handoffs(status);
        CREATE TABLE IF NOT EXISTS bot_executions (
          run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, item_id TEXT NOT NULL,
          status TEXT NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bot_execution_status ON bot_executions(status);
        CREATE UNIQUE INDEX IF NOT EXISTS bot_execution_request ON bot_executions(item_id,json_extract(data,'$.requestId'));
        CREATE UNIQUE INDEX IF NOT EXISTS bot_execution_claim ON bot_executions(item_id)
          WHERE status IN ('queued','running');
      `);
    });
  }

  /** The shared connection may outlive the assistant, or be closed before it. */
  get open(): boolean { return this.db.isOpen; }

  /** Write lock before read/check/write; all callbacks synchronous. Never run external work inside. */
  atomic<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? "SAVEPOINT bot_write" : "BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec(nested ? "RELEASE bot_write" : "COMMIT");
      return result;
    } catch (e) {
      this.db.exec(nested ? "ROLLBACK TO bot_write; RELEASE bot_write" : "ROLLBACK");
      throw e;
    }
  }

  generation(id: string): string | undefined {
    return this.db.prepare("SELECT generation FROM project_bots WHERE project_id=?").get(id)?.generation as string | undefined;
  }

  pendingDecisions(): Pick<ProjectItemRecord, "projectId" | "itemId" | "title" | "summary" | "createdAt">[] {
    return this.db.prepare(`SELECT project_id AS projectId,item_id AS itemId,title,summary,created_at AS createdAt
      FROM project_items WHERE status='needs_you'`).all() as unknown as ReturnType<BotCollaborationStore["pendingDecisions"]>;
  }

  createRoom(input: Pick<BotRoomRecord, "name" | "memberBotIds" | "leadBotId" | "replyMode">): BotRoomRecord {
    return this.atomic(() => {
      const id = randomUUID();
      const now = this.now();
      this.db.prepare("INSERT INTO bot_rooms(room_id,name,lead,mode,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(id, input.name, input.leadBotId, input.replyMode, now, now);
      const add = this.db.prepare("INSERT INTO bot_room_members(room_id,bot_id) VALUES(?,?)");
      for (const bot of input.memberBotIds) {
        if (!this.generation(bot)) missing("未找到房间成员");
        add.run(id, bot);
      }
      return this.room(id);
    });
  }

  room(id: string): BotRoomRecord {
    const row = this.db.prepare(ROOM_QUERY + " WHERE r.room_id=?").get(id);
    if (!row) missing("房间不存在");
    return readRoom(row);
  }

  listRooms(): BotRoomRecord[] {
    return this.db.prepare(ROOM_QUERY + " ORDER BY r.updated_at DESC,r.rowid DESC").all().map(readRoom);
  }

  messagePage(roomId: string, cursor: { before?: number; after?: number }, byteBudget: number): BotRoomMessagePage {
    const room = this.room(roomId);
    const forward = cursor.after !== undefined;
    const range = forward ? "sequence>? ORDER BY sequence" : "sequence<? ORDER BY sequence DESC";
    const rows = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND " + range)
      .iterate(roomId, cursor.after ?? cursor.before ?? Number.MAX_SAFE_INTEGER);
    // Bound both the wire payload and the number of tiny messages. Always admit the
    // first row, even if escaping the JSON takes a full-size message over budget.
    const messages: BotRoomMessage[] = [];
    let used = 0;
    let hasMore = false;
    for (const row of rows) {
      used += Buffer.byteLength(String(row.data));
      if (messages.length >= PROJECT_BOT_LIMITS.maxHandoverMessages || (messages.length && used > byteBudget)) {
        hasMore = true;
        break;
      }
      messages.push(decode<BotRoomMessage>(row));
    }
    const end = messages.at(-1)?.sequence;
    return {
      room, hasMore, messages: forward ? messages : messages.reverse(),
      ...(hasMore ? (forward ? { nextAfterSequence: end } : { nextBeforeSequence: end }) : {}),
    };
  }

  listMessages(roomId: string): BotRoomMessage[] {
    this.room(roomId);
    return this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? ORDER BY sequence").all(roomId).map(decode<BotRoomMessage>);
  }

  findMessage(roomId: string, requestId: string): BotRoomMessage | undefined {
    const row = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND request_id=?").get(roomId, requestId);
    return row && decode<BotRoomMessage>(row);
  }

  nextSequence(roomId: string): number {
    const row = this.db.prepare("UPDATE bot_rooms SET sequence=sequence+1,updated_at=? WHERE room_id=? RETURNING sequence").get(this.now(), roomId);
    if (!row) missing("房间不存在");
    return Number(row.sequence);
  }

  appendMessage(input: Omit<BotRoomMessage, "messageId" | "createdAt" | "sequence">, requestId?: string): BotRoomMessage {
    const message = { ...input, sequence: this.nextSequence(input.roomId), messageId: randomUUID(), createdAt: this.now() };
    this.db.prepare("INSERT INTO bot_room_messages(room_id,sequence,request_id,data) VALUES(?,?,?,?)")
      .run(input.roomId, message.sequence, requestId ?? null, JSON.stringify(message));
    return message;
  }

  stopRoom(roomId: string): BotRoomRecord {
    return this.atomic(() => {
      this.db.prepare("UPDATE bot_rooms SET stopped=sequence,updated_at=? WHERE room_id=?").run(this.now(), roomId);
      const rows = this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? AND status IN ('queued','running')").all(roomId);
      for (const row of rows) this.updateHandoff({ ...decode<BotHandoffRecord>(row), status: "stopped" });
      return this.room(roomId);
    });
  }

  deleteRoom(roomId: string): void {
    this.atomic(() => {
      this.room(roomId);
      this.db.prepare("DELETE FROM bot_handoffs WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_room_messages WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_room_members WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_rooms WHERE room_id=?").run(roomId);
    });
  }

  removeBot(id: string): void {
    for (const row of this.db.prepare("SELECT room_id FROM bot_room_members WHERE bot_id=?").all(id)) {
      const room = this.stopRoom(String(row.room_id));
      const next = room.memberBotIds.find(member => member !== id);
      if (!next) this.deleteRoom(room.roomId);
      else {
        this.db.prepare("DELETE FROM bot_room_members WHERE room_id=? AND bot_id=?").run(room.roomId, id);
        if (room.leadBotId === id) this.db.prepare("UPDATE bot_rooms SET lead=? WHERE room_id=?").run(next, room.roomId);
      }
    }
    this.db.prepare("DELETE FROM bot_handoffs WHERE sender=? OR target=?").run(id, id);
    this.db.prepare("DELETE FROM bot_executions WHERE project_id=?").run(id);
    // A replacement with the same public id must never inherit incoming grants.
    for (const row of this.db.prepare("SELECT project_id,collaboration_json FROM project_bots WHERE project_id<>?").all(id)) {
      const profile = JSON.parse(String(row.collaboration_json));
      if (!profile.handoffGrants?.includes(id)) continue;
      profile.handoffGrants = profile.handoffGrants.filter((grant: string) => grant !== id);
      this.db.prepare("UPDATE project_bots SET collaboration_json=?,updated_at=? WHERE project_id=?")
        .run(JSON.stringify(profile), this.now(), String(row.project_id));
    }
  }

  insertHandoff(run: BotHandoffRecord): void {
    this.db.prepare(`INSERT INTO bot_handoffs(run_id,request_id,room_id,sequence,sender,target,status,data)
      VALUES(?,?,?,?,?,?,?,?)`).run(run.runId, run.requestId ?? null, run.roomId ?? null,
      run.sequence, run.fromBotId, run.toBotId, run.status, JSON.stringify(run));
  }

  handoff(id: string, byRequest = false): BotHandoffRecord | undefined {
    const row = this.db.prepare(byRequest ? "SELECT data FROM bot_handoffs WHERE request_id=?" : "SELECT data FROM bot_handoffs WHERE run_id=?").get(id);
    return row && decode<BotHandoffRecord>(row);
  }

  listHandoffs(roomId?: string, sequence?: number): BotHandoffRecord[] {
    const rows = roomId === undefined ? this.db.prepare("SELECT data FROM bot_handoffs ORDER BY rowid DESC").all()
      : sequence === undefined ? this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? ORDER BY rowid DESC").all(roomId)
      : this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? AND sequence=? ORDER BY rowid").all(roomId, sequence);
    return rows.map(decode<BotHandoffRecord>);
  }

  failedHandoffs(): BotHandoffRecord[] {
    return this.db.prepare("SELECT data FROM bot_handoffs WHERE status='failed'").all().map(decode<BotHandoffRecord>);
  }

  activeHandoffs(): BotHandoffRecord[] {
    return this.db.prepare("SELECT data FROM bot_handoffs WHERE status IN ('queued','running')").all().map(decode<BotHandoffRecord>);
  }

  updateHandoff(run: BotHandoffRecord): BotHandoffRecord {
    const next = { ...run, updatedAt: this.now() };
    const written = this.db.prepare("UPDATE bot_handoffs SET status=?,data=? WHERE run_id=? AND status IN ('queued','running')")
      .run(next.status, JSON.stringify(next), run.runId);
    if (!written.changes) conflict("转交已结束");
    return next;
  }

  activeExecutions(): BotExecution[] {
    return this.db.prepare("SELECT data FROM bot_executions WHERE status IN ('queued','running')").all().map(decode<BotExecution>);
  }

  execution(itemId: string): BotExecution | undefined {
    const row = this.db.prepare("SELECT data FROM bot_executions WHERE item_id=? ORDER BY rowid DESC LIMIT 1").get(itemId);
    return row && decode<BotExecution>(row);
  }

  executionByRequest(itemId: string, requestId: string): BotExecution | undefined {
    const row = this.db.prepare("SELECT data FROM bot_executions WHERE item_id=? AND json_extract(data,'$.requestId')=?")
      .get(itemId, requestId);
    return row && decode<BotExecution>(row);
  }

  insertExecution(run: BotExecution): void {
    this.db.prepare("INSERT INTO bot_executions(run_id,project_id,item_id,status,data) VALUES(?,?,?,?,?)")
      .run(run.runId, run.projectId, run.itemId, run.status, JSON.stringify(run));
  }

  updateExecution(run: BotExecution): BotExecution {
    const next = { ...run, updatedAt: this.now() };
    const written = this.db.prepare("UPDATE bot_executions SET status=?,data=? WHERE run_id=? AND status IN ('queued','running')")
      .run(next.status, JSON.stringify(next), run.runId);
    if (!written.changes) conflict("派发已结束");
    return next;
  }
}
