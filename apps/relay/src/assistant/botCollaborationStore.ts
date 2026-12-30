import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PROJECT_BOT_LIMITS, type BotHandoffRecord, type BotRoomDetail, type BotRoomKind,
  type BotRoomMessage, type BotRoomMessagePage, type BotRoomRecord, type BotRoomTurnTarget, type BotRoomTurnResult, type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import { PhoneTeamStore } from "./phoneTeamStore.ts";
import { CollabBotImages } from "./collabBotImages.ts";
import { CollabBotArchives } from "./collabBotArchives.ts";
import { classifyBotFailureFromReason, safeModelError } from "./collabBotModelResolver.ts";
import { conflict, missing, required } from "./botCollaborationProfile.ts";
import {
  directReceipt, installRoomSchema, readRoom, runQuestionSequence, DIRECT_ROOM, PUBLIC_HANDOFF, ROOM_OWNER,
  ROOM_QUERY, VISIBLE_HANDOFF, VISIBLE_ROOM, type DirectRunRecord,
} from "./botCollaborationRooms.ts";

export interface BotExecution {
  /** A single confirmed delivery. Generic approval can never relaunch it. */
  origin?: "owner_project_handoff";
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

export class BotCollaborationStore {
  readonly phoneTeam: PhoneTeamStore;
  readonly archives: CollabBotArchives;
  readonly images: CollabBotImages;
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number) {
    this.db = db;
    this.phoneTeam = new PhoneTeamStore(db, this, now);
    this.archives = new CollabBotArchives(db);
    this.images = new CollabBotImages(db);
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
        CREATE TABLE IF NOT EXISTS bot_room_stopped_requests (
          room_id TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(room_id,request_id)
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
      installRoomSchema(db);
      this.archives.install();
      this.phoneTeam.install();
      this.images.install();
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

  openDirectRoom(botId: string, byteBudget: number, topic?: { name: string; id?: string }): BotRoomDetail {
    return this.atomic(() => {
      const topicId = topic ? (topic.id ?? randomUUID()) : "";
      const title = topic ? required(topic.name, PROJECT_BOT_LIMITS.maxNameChars) : undefined;
      const bot = this.db.prepare("SELECT name,generation FROM project_bots WHERE project_id=?").get(botId);
      if (!bot?.generation) missing("项目成员不存在");
      const current = this.db.prepare(`SELECT room_id FROM bot_rooms WHERE kind='direct'
        AND owner_scope=${ROOM_OWNER} AND direct_bot_id=? AND bot_generation=? AND topic_id=?`).get(botId, bot.generation, topicId);
      const id = current ? String(current.room_id) : randomUUID();
      if (!current) {
        const now = this.now();
        this.db.prepare(`INSERT INTO bot_rooms(room_id,name,lead,mode,created_at,updated_at,kind,owner_scope,direct_bot_id,bot_generation,topic_id)
          VALUES(?,?,?,'lead',?,?,'direct',${ROOM_OWNER},?,?,?)`).run(id, title ?? String(bot.name), botId, now, now, botId, bot.generation, topicId);
        this.db.prepare("INSERT INTO bot_room_members(room_id,bot_id) VALUES(?,?)").run(id, botId);
      }
      const { room, ...page } = this.messagePage(id, {}, byteBudget);
      return { ...room, ...page };
    });
  }

  room(id: string): BotRoomRecord {
    const row = this.db.prepare(ROOM_QUERY + " WHERE r.room_id=? AND " + VISIBLE_ROOM).get(id);
    if (!row) missing("房间不存在");
    return readRoom(row);
  }

  listRooms(kind: BotRoomKind | "all" = "group", botId?: string): BotRoomRecord[] {
    const filter = kind === "all" ? VISIBLE_ROOM : kind === "direct" ? DIRECT_ROOM : "r.kind='group'";
    const target = botId === undefined ? "" : " AND r.direct_bot_id=?";
    return this.db.prepare(ROOM_QUERY + " WHERE (" + filter + ")" + target + " ORDER BY r.updated_at DESC,r.rowid DESC")
      .all(...(botId === undefined ? [] : [botId])).map(readRoom);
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
    this.room(roomId);
    const row = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND request_id=?").get(roomId, requestId);
    return row && decode<BotRoomMessage>(row);
  }

  findMessageById(roomId: string, messageId: string): BotRoomMessage | undefined {
    this.room(roomId);
    const row = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND json_extract(data,'$.messageId')=?").get(roomId, messageId);
    return row && decode<BotRoomMessage>(row);
  }

  findUserMessageBySequence(roomId: string, sequence: number): BotRoomMessage | undefined {
    const row = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND sequence=? AND json_extract(data,'$.role')='user'").get(roomId, sequence);
    return row && decode<BotRoomMessage>(row);
  }

  findRetryForRun(roomId: string, parentRunId: string): BotHandoffRecord | undefined {
    const row = this.db.prepare(`SELECT data FROM bot_handoffs h WHERE h.room_id=?
      AND json_extract(h.data,'$.parentRunId')=? AND ${VISIBLE_HANDOFF} ORDER BY h.rowid DESC LIMIT 1`).get(roomId, parentRunId);
    return row && decode<BotHandoffRecord>(row);
  }

  nextSequence(roomId: string): number {
    const row = this.db.prepare(`UPDATE bot_rooms AS r SET sequence=sequence+1,updated_at=?
      WHERE room_id=? AND ${VISIBLE_ROOM} RETURNING sequence`).get(this.now(), roomId);
    if (!row) missing("房间不存在");
    return Number(row.sequence);
  }

  appendMessage(input: Omit<BotRoomMessage, "messageId" | "createdAt" | "sequence">, requestId?: string): BotRoomMessage {
    const message = this.images.attach({ ...input, sequence: this.nextSequence(input.roomId), messageId: randomUUID(), createdAt: this.now() });
    this.db.prepare("INSERT INTO bot_room_messages(room_id,sequence,request_id,data) VALUES(?,?,?,?)")
      .run(input.roomId, message.sequence, requestId ?? null, JSON.stringify(message));
    return message;
  }

  prevented(roomId: string, requestId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM bot_room_stopped_requests WHERE room_id=? AND request_id=?").get(roomId, requestId);
  }

  stopTurn(roomId: string, target: BotRoomTurnTarget): { result: BotRoomTurnResult; room: BotRoomRecord } {
    return this.atomic(() => {
      const room = this.room(roomId);
      if (room.createdAt !== target.createdAt) conflict("房间已变更，请重新确认");
      if ("sequence" in target) {
        if (target.sequence !== room.sequence) conflict("当前轮次已变更，请重新确认");
        return room.busy ? { result: "stopped", room: this.stopRoom(roomId) } : { result: "settled", room };
      }
      const question = this.findMessage(roomId, target.requestId);
      if (!question) {
        // A stop can beat its POST to this transaction. Only this exact request
        // is fenced, including a retransmission after an ambiguous receipt.
        this.db.prepare("INSERT OR IGNORE INTO bot_room_stopped_requests(room_id,request_id) VALUES(?,?)")
          .run(roomId, target.requestId);
        return { result: "prevented", room };
      }
      const active = this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? AND status IN ('queued','running')")
        .all(roomId).map(decode<BotHandoffRecord>);
      const matching = active.filter(run => run.sequence === question.sequence);
      if (!matching.length) return { result: "settled", room };
      if (room.sequence === question.sequence && matching.length === active.length) {
        return { result: "stopped", room: this.stopRoom(roomId) };
      }
      // Another request is already running: do not advance the room-wide fence.
      for (const run of matching) this.updateHandoff({ ...run, status: "stopped", failureCode: "stopped" });
      return { result: "stopped", room: this.room(roomId) };
    });
  }

  stopRoom(roomId: string): BotRoomRecord {
    return this.atomic(() => {
      this.room(roomId);
      this.db.prepare("UPDATE bot_rooms SET stopped=sequence,updated_at=?,run_revision=run_revision+(stopped<sequence) WHERE room_id=?")
        .run(this.now(), roomId);
      const rows = this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? AND status IN ('queued','running')").all(roomId);
      for (const row of rows) this.updateHandoff({ ...decode<BotHandoffRecord>(row), status: "stopped", failureCode: "stopped" });
      return this.room(roomId);
    });
  }

  isRoomDeleted(roomId: string): boolean {
    // A hidden or archived room is not a deleted room.
    return !this.db.prepare("SELECT 1 FROM bot_rooms WHERE room_id=?").get(roomId);
  }

  deleteRoom(roomId: string): void {
    this.atomic(() => {
      this.room(roomId);
      this.db.prepare("DELETE FROM bot_handoffs WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_room_messages WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_room_stopped_requests WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_room_members WHERE room_id=?").run(roomId);
      this.db.prepare("DELETE FROM bot_rooms WHERE room_id=?").run(roomId);
    });
  }

  roomIdsForBot(id: string): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT r.room_id FROM bot_rooms r LEFT JOIN bot_room_members m ON m.room_id=r.room_id WHERE r.direct_bot_id=? OR m.bot_id=?`)
      .all(id, id) as Array<{ room_id?: string }>;
    return rows.map((r) => String(r.room_id ?? "")).filter(Boolean);
  }

  removeBot(id: string): void {
    this.phoneTeam.remove(id);
    for (const row of this.db.prepare(`SELECT r.room_id FROM bot_room_members m JOIN bot_rooms r ON r.room_id=m.room_id
        WHERE m.bot_id=? AND ${VISIBLE_ROOM}`).all(id)) {
      const room = this.stopRoom(String(row.room_id));
      const next = room.memberBotIds.find(member => member !== id);
      if (!next) this.deleteRoom(room.roomId);
      else {
        this.db.prepare("DELETE FROM bot_room_members WHERE room_id=? AND bot_id=?").run(room.roomId, id);
        if (room.leadBotId === id) this.db.prepare("UPDATE bot_rooms SET lead=? WHERE room_id=?").run(next, room.roomId);
      }
    }
    // Also clean orphaned / stale-generation direct rooms and handoffs not matched by VISIBLE_ROOM / PUBLIC_HANDOFF.
    for (const row of this.db.prepare("SELECT room_id FROM bot_rooms WHERE direct_bot_id=?").all(id)) {
      const staleRoomId = String(row.room_id);
      this.db.prepare("DELETE FROM bot_handoffs WHERE room_id=?").run(staleRoomId);
      this.db.prepare("DELETE FROM bot_room_messages WHERE room_id=?").run(staleRoomId);
      this.db.prepare("DELETE FROM bot_room_members WHERE room_id=?").run(staleRoomId);
      this.db.prepare("DELETE FROM bot_rooms WHERE room_id=?").run(staleRoomId);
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

  /** Commit the fence with the profile write; engine cancellation follows COMMIT. */
  fenceBot(id: string): void {
    this.phoneTeam.fence(id);
    for (const run of this.activeHandoffs()) {
      if (run.toBotId === id || run.fromBotId === id) this.updateHandoff({ ...run, status: "stopped", failureCode: "stopped" });
    }
    for (const run of this.activeExecutions()) {
      if (run.projectId === id && !run.agentKey) this.updateExecution({ ...run, status: "stopped" });
    }
    this.db.prepare("UPDATE bot_rooms SET run_revision=run_revision+1,updated_at=? WHERE direct_bot_id=?")
      .run(this.now(), id);
  }

  insertHandoff(run: DirectRunRecord): void {
    // A disabled group participant must not roll back the other participants' submissions.
    if (!run.roomId || this.room(run.roomId)?.kind !== "group") this.archives.reserve(run.toBotId, this.now());
    this.db.prepare(`INSERT INTO bot_handoffs(run_id,request_id,room_id,sequence,sender,target,status,data)
      VALUES(?,?,?,?,?,?,?,?)`).run(run.runId, run.requestId ?? null, run.roomId ?? null,
      run.sequence, run.fromBotId, run.toBotId, run.status, JSON.stringify(run));
  }

  handoff(id: string, byRequest = false): BotHandoffRecord | undefined {
    const key = byRequest ? "request_id" : "run_id";
    const row = this.db.prepare(`SELECT data FROM bot_handoffs h WHERE h.${key}=? AND ${VISIBLE_HANDOFF}`).get(id);
    return row && decode<BotHandoffRecord>(row);
  }

  listHandoffs(roomId?: string, sequence?: number): BotHandoffRecord[] {
    if (roomId !== undefined) this.room(roomId);
    const rows = roomId === undefined ? this.db.prepare("SELECT data FROM bot_handoffs h WHERE " + PUBLIC_HANDOFF + " ORDER BY rowid DESC").all()
      : sequence === undefined ? this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? ORDER BY rowid DESC").all(roomId)
      : this.db.prepare("SELECT data FROM bot_handoffs WHERE room_id=? AND sequence=? ORDER BY rowid").all(roomId, sequence);
    return rows.map(decode<BotHandoffRecord>);
  }

  failedHandoffs(): BotHandoffRecord[] {
    return this.db.prepare("SELECT data FROM bot_handoffs h WHERE status='failed' AND " + PUBLIC_HANDOFF).all().map(decode<BotHandoffRecord>);
  }

  activeHandoffs(): BotHandoffRecord[] {
    return this.db.prepare("SELECT data FROM bot_handoffs h WHERE status IN ('queued','running') AND " + VISIBLE_HANDOFF).all().map(decode<BotHandoffRecord>);
  }

  activeRunId(roomId: string): string | undefined {
    return this.db.prepare(`SELECT h.run_id FROM bot_handoffs h WHERE h.room_id=?
      AND h.status IN ('queued','running') AND ${VISIBLE_HANDOFF}`).get(roomId)?.run_id as string | undefined;
  }

  /** Most recent complete pairs first; a direct handoff contains the full (never excerpted) question. */
  *directHistory(run: DirectRunRecord) {
    if (!run.roomId || this.room(run.roomId).directBotId !== run.toBotId) conflict("直聊目标已变更");
    const qSeq = runQuestionSequence(run);
    const rows = this.db.prepare(`SELECT h.data FROM bot_handoffs h WHERE h.room_id=? AND h.target=?
      AND h.sequence<? AND COALESCE(CAST(json_extract(h.data,'$.questionSequence') AS INTEGER), h.sequence)<>?
      AND h.status='answered' ORDER BY h.sequence DESC LIMIT ?`)
      .iterate(run.roomId, run.toBotId, run.sequence, qSeq, Math.floor(PROJECT_BOT_LIMITS.maxHandoverMessages / 2));
    for (const row of rows) {
      const turn = decode<BotHandoffRecord>(row);
      if (turn.answer) yield { question: turn.text, answer: turn.answer };
    }
  }

  /** Record the existence of an observed read, never the tool output or any reasoning. */
  recordProjectRead(runId: string) {
    this.db.prepare("UPDATE bot_handoffs SET data=json_set(data,'$.readProgress',1) WHERE run_id=? AND status='running'").run(runId);
  }

  updateHandoff(run: DirectRunRecord & { readProgress?: number }): BotHandoffRecord {
    return this.atomic(() => {
      const next = { ...run, updatedAt: this.now() };
      const room = run.roomId ? this.room(run.roomId) : undefined;
      const written = this.db.prepare(`UPDATE bot_handoffs SET status=?,data=?
        WHERE run_id=? AND room_id IS ? AND sequence=? AND sender=? AND target=? AND status IN ('queued','running')`)
        .run(next.status, JSON.stringify(next), run.runId, run.roomId ?? null, run.sequence, run.fromBotId, run.toBotId);
      if (!written.changes) conflict("转交已结束");
      if (room?.kind === "direct") {
        const questionSeq = runQuestionSequence(next);
        const row = this.db.prepare("SELECT data FROM bot_room_messages WHERE room_id=? AND sequence=?").get(room.roomId, questionSeq);
        if (!row || room.directBotId !== run.toBotId) conflict("直聊目标已变更");
        const receipt = directReceipt(next, decode<BotRoomMessage>(row));
        if (receipt) this.appendMessage({
          ...receipt,
          ...(next.status === "answered" && run.readProgress === 1 && { step: "read_project_progress" as const }),
        });
      } else if (room && next.status === "failed" && safeModelError(next.error)) {
        const cls = classifyBotFailureFromReason(next.error, next.status);
        this.appendMessage({ role: "system", roomId: room.roomId, botId: next.toBotId, runId: next.runId,
          runStatus: "failed", failureCode: next.failureCode ?? cls.code, text: next.error!, failureReason: next.error });
      }
      return next;
    });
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
    this.archives.reserve(run.projectId, this.now());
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
