import { randomUUID } from "node:crypto";
import {
  BOT_ANSWER_PREFIX, BOT_HANDOFF_MAX_DEPTH, BOT_MENTION_CONTEXT_AFTER, BOT_MENTION_CONTEXT_BEFORE, PROJECT_BOT_LIMITS,
  BOT_ROOM_MEMBER_ERROR, BOT_ROOM_MAX_TEXT, BOT_ROOM_MENTION_REQUIRED, BOT_ROOM_REQUEST_CANCELLED, botRoomMentionPlan, sameBotRoomMembers, sliceMentionContext, type BotRoomTurnTarget,
  type BotHandoffRecord, type BotHandoffRequest, type BotRoomBusyResponse, type BotRoomDetail, type BotRoomRecord,
  type BotRoomRetryRequest, type BotRoomRetryResponse, type BotTurnFailureCode,
  type NeedsYouItem, type NeedsYouOverview, type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";
import type { ProjectBotStore } from "./projectBotStore.ts";
import type { BotCollaborationStore } from "./botCollaborationStore.ts";
import { MAX_PROJECT_BOT_BODY_BYTES, ProjectBotStoreError, botId, botIds, conflict, forbidden, invalid, missing, required } from "./botCollaborationProfile.ts";
import { botTask, BotExecutionBridge, resultOf, type CollaborationServices } from "./botCollaborationBridge.ts";
import { registerRunSpaceContext, unregisterRunSpaceContext } from "./collabBotSpaceContext.ts";
import { directQuestion, directRequestId, type RoomTurn } from "./roomContext.ts";
import { isRunStoppedByRoom, nextRetryGeneration, runQuestionSequence, USER_ORIGIN, type DirectRunRecord } from "./botCollaborationRooms.ts";
import { RoomLiveFeed } from "./botRoomLive.ts";

// The excerpt budget applies only to handoff summaries, never to the job sent to a model.
export { MAX_PROJECT_BOT_BODY_BYTES };
const MAX_REQUEST_TEXT = BOT_MENTION_CONTEXT_BEFORE + BOT_MENTION_CONTEXT_AFTER;
type RoomInput = Pick<BotRoomRecord, "name" | "memberBotIds"> & Partial<Pick<BotRoomRecord, "leadBotId" | "replyMode">>;

function scope(bot?: ProjectBotRecord) {
  return { botId: bot?.projectId, deviceId: bot?.deviceId, spaceId: bot?.spaceId, spaceName: bot?.spaceName, agentKey: bot?.boundAgentKey };
}

/** No inference, timers, network calls or writes on the overview read path. */
export function buildNeedsYouOverview(projects: ProjectBotStore, services: CollaborationServices, generatedAt: number): NeedsYouOverview {
  const items: NeedsYouItem[] = [];
  const bots = new Map(projects.listBots().map(bot => [bot.projectId, bot]));
  const online = new Set(services.host?.devices().filter(d => d.kind === "host" && d.online).map(d => d.id));
  const seenAgents = new Set<string>();
  for (const a of services.host?.agents() ?? []) {
    if (!online.has(a.deviceId) || a.isShell || a.dormant || a.exitedToShell || seenAgents.has(a.key)) continue;
    if (a.status !== "blocked" && !a.interaction && !a.statusKind && !a.errored) continue;
    seenAgents.add(a.key);
    const bound = [...bots.values()].find(b => b.boundAgentKey === a.key && (!b.deviceId || b.deviceId === a.deviceId));
    items.push({
      ...scope(bound), id: "agent:" + a.key, urgency: "now", source: "agent_blocked", deviceId: a.deviceId,
      title: a.title || a.name || a.harness, summary: a.interaction?.prompt || a.statusNote || "会话需要你处理",
      createdAt: a.statusSince ?? a.updatedAt, agentKey: a.key, actionLabel: "打开会话",
    });
  }
  const seenTasks = new Set<string>();
  const seenApprovals = new Set<string>();
  for (const item of [...(services.items?.() ?? [])].reverse()) {
    const { action, notice } = item;
    if (action && !seenApprovals.has(action.id)) {
      seenApprovals.add(action.id);
      const expires = action.expiresAt ?? action.createdAt + ASSISTANT_ACTION_TTL_MS;
      if (action.state === "pending" && generatedAt < expires) items.push({
        id: "approval:" + action.id, urgency: "now", source: "approval", itemId: item.id,
        title: action.agentTitle || "等待你的批准", summary: action.summary || item.text, createdAt: action.createdAt,
        agentKey: action.agent, deviceId: action.device, actionLabel: "查看审批",
      });
    }
    if (notice?.kind !== "reminder" || !notice.taskId || seenTasks.has(notice.taskId)) continue;
    seenTasks.add(notice.taskId);
    // Consume the latest run even when it is resolved: an old failure must not reappear
    // after a successful retry, or after acknowledging the current incident.
    const tier = item.triageTier ?? notice.triageTier;
    if (item.acknowledged || notice.acknowledged || tier === 0) continue;
    const verdict = notice.verdict;
    if (verdict === "ok" || verdict === "running" || verdict === "progress") continue;
    const urgent = notice.urgent || tier === 2 || verdict === "decide";
    if (!urgent && !verdict && !notice.actions?.length && !item.actions?.length) continue;
    items.push({
      id: "schedule:" + notice.taskId, source: "schedule", itemId: item.id,
      urgency: urgent ? "now" : "today",
      title: notice.title, summary: notice.body, createdAt: notice.ts, agentKey: notice.agent, actionLabel: "查看结果",
    });
  }
  for (const item of projects.collaboration.pendingDecisions()) {
    const bot = bots.get(item.projectId);
    if (bot) items.push({
      ...scope(bot), id: "decision:" + item.itemId, source: "bot_decision", urgency: "now",
      title: item.title, summary: item.summary, itemId: item.itemId, createdAt: item.createdAt, actionLabel: "去决定",
    });
  }
  for (const run of projects.collaboration.failedHandoffs()) {
    const bot = bots.get(run.toBotId);
    if (bot) items.push({
      ...scope(bot), id: "handoff:" + run.runId, source: "handoff", urgency: "today",
      title: "转交遇阻 · " + bot.name, summary: run.error || "未收到答复", createdAt: run.updatedAt,
      itemId: run.itemId, actionLabel: "查看转交",
    });
  }
  items.sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const nowCount = items.filter(item => item.urgency === "now").length;
  return { generatedAt, items, nowCount, todayCount: items.length - nowCount };
}

export class BotCollaborationRuntime {
  readonly store: BotCollaborationStore;
  readonly bridge: BotExecutionBridge;
  private readonly projects: ProjectBotStore;
  private readonly services: CollaborationServices;
  private readonly now: () => number;
  private readonly jobs = new Map<string, string>();
  // Live authorization is intentionally process-local. Recovery never replays an interrupted request.
  private readonly roomAccess = new Map<string, RoomTurn>();
  private readonly live: RoomLiveFeed;
  private closed = false;

  constructor(projects: ProjectBotStore, services: CollaborationServices, now: () => number) {
    this.projects = projects;
    this.store = projects.collaboration;
    this.services = services;
    this.now = now;
    this.live = new RoomLiveFeed(services.onRoomChange);
    this.bridge = new BotExecutionBridge(projects, services, now,
      job => this.finish(String(job.meta?.runId), resultOf(job)), runId => this.roomTurn(runId), this.live);
    this.recover();
  }

  private recover(): void {
    this.store.atomic(() => {
      for (const run of this.store.activeHandoffs()) {
        const direct = run.roomId && this.store.room(run.roomId).kind === "direct";
        this.store.updateHandoff({
          ...run,
          status: direct ? "unverified" : "failed",
          failureCode: direct ? "unverified" : "cloud_error",
          error: "转交被中断，未自动重试",
        });
      }
    });
  }

  buildNeedsYouOverview(): NeedsYouOverview { return buildNeedsYouOverview(this.projects, this.services, this.now()); }

  openDirectRoom(id: string): BotRoomDetail {
    return this.store.openDirectRoom(botId(id), MAX_PROJECT_BOT_BODY_BYTES);
  }

  private roomTurn(runId: string): RoomTurn | undefined {
    const turn = this.roomAccess.get(runId);
    try { return turn?.authorized() === true ? turn : undefined; } catch { return; }
  }

  createRoom(input: RoomInput): BotRoomRecord {
    const memberBotIds = botIds(input.memberBotIds);
    if (!memberBotIds.length) invalid("请至少选择一位成员");
    const leadBotId = input.leadBotId == null ? memberBotIds[0]! : botId(input.leadBotId);
    if (!memberBotIds.includes(leadBotId)) forbidden("主持人必须是房间成员");
    const replyMode = input.replyMode ?? "lead";
    if (!["lead", "all", "mentions"].includes(replyMode)) invalid("无效的回复方式");
    return this.store.createRoom({ name: required(input.name, PROJECT_BOT_LIMITS.maxNameChars), memberBotIds, leadBotId, replyMode });
  }

  private bot(id: string): ProjectBotRecord {
    return this.projects.getBot(botId(id)) ?? missing("项目成员不存在");
  }

  private authorize(from: string, to: string, room?: BotRoomRecord): void {
    if (from === to) conflict("不能循环转交");
    const source = this.bot(from);
    this.bot(to);
    if (!source.handoffGrants?.includes(to)) forbidden("未获转交授权");
    if (room && (!room.memberBotIds.includes(from) || !room.memberBotIds.includes(to))) forbidden("禁止向房间外转交");
  }

  private depthOf(request: BotHandoffRequest, room?: BotRoomRecord): number {
    const visited = new Set([request.toBotId, request.fromBotId]);
    let parentId = request.parentRunId;
    let sender = request.fromBotId;
    let depth = 1;
    while (parentId) {
      const parent = this.store.handoff(parentId);
      if (!parent || parent.toBotId !== sender || parent.roomId !== request.roomId) forbidden("转交来源与上下文不符");
      if (parent.status === "stopped" || parent.status === "failed" || parent.status === "unverified" || (room && parent.sequence <= room.stoppedThroughSequence)) {
        conflict("前序转交已停止或失败");
      }
      if (visited.has(parent.fromBotId)) conflict("禁止循环转交");
      if (++depth > BOT_HANDOFF_MAX_DEPTH) conflict("已达转交层数上限");
      visited.add(parent.fromBotId);
      sender = parent.fromBotId;
      parentId = parent.parentRunId;
    }
    if (request.depth !== undefined && request.depth !== depth) invalid("转交层数不符");
    return depth;
  }

  private enqueue(req: BotHandoffRequest, sequence: number, depth: number, directRunId?: string): BotHandoffRecord {
    if (this.closed) conflict("服务正在停止");
    if (!directRunId) botTask(this.bot(req.toBotId), { kind: req.kind, text: req.text });
    const now = this.now();
    const run: BotHandoffRecord = { ...req, runId: directRunId ?? randomUUID(), status: "queued", sequence, depth, createdAt: now, updatedAt: now };
    this.store.insertHandoff(run);
    return run;
  }

  dispatchBotHandoff(input: BotHandoffRequest, authorized?: () => boolean): BotHandoffRecord {
    const { kind } = input;
    if (kind !== "question" && kind !== "handoff") invalid("无效的转交方式");
    const req: BotHandoffRequest = {
      kind, fromBotId: botId(input.fromBotId), toBotId: botId(input.toBotId), text: required(input.text, MAX_REQUEST_TEXT),
    };
    for (const key of ["roomId", "parentRunId", "itemId", "requestId"] as const) {
      if (input[key] !== undefined) req[key] = required(input[key]);
    }
    const result = this.store.atomic(() => {
      const room = req.roomId ? this.store.room(req.roomId) : undefined;
      if (room?.kind === "direct") forbidden("直聊不支持成员转交");
      this.authorize(req.fromBotId, req.toBotId, room);
      if (req.itemId) this.projects.getItemScoped(req.fromBotId, req.itemId);
      const previous = req.requestId && this.store.handoff(req.requestId, true);
      if (previous) {
        for (const key of ["fromBotId", "toBotId", "kind", "text", "roomId", "itemId", "parentRunId"] as const) {
          if (previous[key] !== req[key]) conflict("请求标识已被其他转交使用");
        }
        return { previous };
      }
      const depth = this.depthOf({ ...req, depth: input.depth }, room);
      return { created: this.enqueue(req, req.roomId ? this.store.nextSequence(req.roomId) : 0, depth) };
    });
    return result.previous ?? this.launch(result.created!, authorized);
  }

  liveReplies(room: BotRoomRecord) {
    return this.live.read(room, id => this.store.handoff(id));
  }

  postRoomMessage(roomId: string, rawText: string, rawRequestId?: string, authorized: () => boolean = () => true,
    expectedMembers?: readonly string[], complete = false) {
    const result = this.store.atomic(() => {
      const room = this.store.room(roomId);
      const direct = room.kind === "direct";
      if (!authorized()) forbidden("房间授权已失效");
      if (expectedMembers && (direct || !expectedMembers.length)) invalid(BOT_ROOM_MEMBER_ERROR);
      const text = direct ? directQuestion(rawText) : required(rawText, BOT_ROOM_MAX_TEXT);
      if (/[\uD800-\uDFFF]/u.test(text)) invalid("消息包含不完整字符，请检查后再发送");
      const requestId = direct ? directRequestId(rawRequestId) : rawRequestId === undefined ? undefined : required(rawRequestId);
      if (requestId && this.store.prevented(roomId, requestId)) conflict(BOT_ROOM_REQUEST_CANCELLED);
      const existing = requestId && this.store.findMessage(roomId, requestId);
      if (existing) {
        if (existing.text !== text) conflict("请求标识已被其他消息使用");
        if (expectedMembers && !sameBotRoomMembers(expectedMembers, existing.mentions)) conflict(BOT_ROOM_MEMBER_ERROR);
        return { message: existing, handoffs: this.store.listHandoffs(roomId, existing.sequence), duplicate: true };
      }
      if (direct) {
        const activeRunId = this.store.activeRunId(roomId);
        if (activeRunId) {
          throw new ProjectBotStoreError(409, "conflict", "上一条仍在处理",
            { error: "busy", activeRunId } satisfies BotRoomBusyResponse);
        }
        // A room-local idempotency key must not be reused as a global handoff key.
        const runId = randomUUID();
        const message = this.store.appendMessage({ roomId, role: "user", text, requestId, runId, runStatus: "sent" }, requestId);
        const run = this.enqueue({ roomId, fromBotId: USER_ORIGIN, toBotId: room.leadBotId, kind: "question", text },
          message.sequence, 1, runId);
        return { message, handoffs: [run], duplicate: false };
      }
      const members = room.memberBotIds.map(id => this.bot(id));
      const plan = botRoomMentionPlan(text, members);
      const mentions = new Map(plan.mentions.map(m => [m.projectId, m.index]));
      if (plan.invalid || (expectedMembers && !sameBotRoomMembers(expectedMembers, [...mentions.keys()]))) {
        conflict(BOT_ROOM_MEMBER_ERROR);
      }
      const targets = mentions.size ? [...mentions.keys()] : room.replyMode === "all" ? room.memberBotIds
        : room.replyMode === "lead" ? [room.leadBotId] : [];
      if (complete && !targets.length) invalid(BOT_ROOM_MENTION_REQUIRED);
      const message = this.store.appendMessage({
        roomId, role: "user", text, ...(mentions.size ? { mentions: [...mentions.keys()] } : {}),
      }, requestId);
      // enqueue validates each complete JSON task against the engine limit inside this
      // transaction. If even one member's context overflows, roll back the whole turn.
      const handoffs = targets.map(toBotId => this.enqueue(
        { roomId, fromBotId: USER_ORIGIN, toBotId, kind: "question", text }, message.sequence, 1));
      return { message, handoffs, duplicate: false };
    });
    const handoffs = result.duplicate ? result.handoffs : result.handoffs.map(run => this.launch(run, authorized));
    if (!result.duplicate) this.live.changed(roomId);
    const room = this.store.room(roomId);
    // Retain the old bounded previews for callers of the legacy endpoint only. The
    // authoritative message, persisted handoffs and launched tasks always contain all text.
    const previews = !complete && room.kind === "group" ? handoffs.map(run => {
      const index = result.message.mentions?.includes(run.toBotId) ?
        botRoomMentionPlan(run.text, room.memberBotIds.map(id => this.bot(id))).mentions.find(m => m.projectId === run.toBotId)?.index : undefined;
      const text = index === undefined ? run.text.slice(0, MAX_REQUEST_TEXT).replace(/[\uD800-\uDBFF]$/u, "") : sliceMentionContext(run.text, index);
      return text === run.text ? run : { ...run, text };
    }) : handoffs;
    return { message: result.message, handoffs: previews, room, deduplicated: result.duplicate };
  }

  /**
   * Idempotently retries a terminal failed/stopped/unverified direct-room turn in place:
   * reuses the original user question & attachments and reads the bot's latest model config
   * without inserting a duplicate user bubble.
   */
  retryDirectRoomMessage(
    roomId: string,
    input: BotRoomRetryRequest,
    authorized: () => boolean = () => true,
  ): BotRoomRetryResponse & { deduplicated: boolean } {
    const requestId = directRequestId(input.requestId);
    const messageId = required(input.messageId);
    const targetRunId = required(input.runId);
    const retryKey = `retry:${roomId}:${requestId}`;

    const result = this.store.atomic(() => {
      const room = this.store.room(roomId);
      if (room.kind !== "direct" || !room.directBotId) forbidden("仅直聊房间支持原地重试");
      if (!authorized()) forbidden("房间授权已失效");

      const existingByReq = this.store.handoff(retryKey, true) as DirectRunRecord | undefined;
      if (existingByReq) {
        if (existingByReq.roomId !== roomId || existingByReq.parentRunId !== targetRunId) {
          conflict("重试请求标识已被其他重试使用");
        }
        const origUser = this.store.findUserMessageBySequence(roomId, runQuestionSequence(existingByReq));
        if (!origUser || origUser.messageId !== messageId) conflict("重试请求标识与原消息不匹配");
        return { run: existingByReq, deduplicated: true };
      }

      const activeRunId = this.store.activeRunId(roomId);
      if (activeRunId) {
        throw new ProjectBotStoreError(409, "conflict", "上一条仍在处理",
          { error: "busy", activeRunId } satisfies BotRoomBusyResponse);
      }

      const targetRun = this.store.handoff(targetRunId) as DirectRunRecord | undefined;
      if (!targetRun || targetRun.roomId !== roomId || targetRun.toBotId !== room.directBotId) {
        missing("未找到目标故障记录");
      }
      if (targetRun.status !== "failed" && targetRun.status !== "stopped" && targetRun.status !== "unverified") {
        conflict("仅失败、已停止或未确认的回复可重试");
      }

      const superseded = this.store.findRetryForRun(roomId, targetRunId);
      if (superseded) {
        conflict("该故障记录已被更新的重试取代");
      }

      const question = this.store.findMessageById(roomId, messageId);
      const targetQuestionSeq = runQuestionSequence(targetRun);
      if (!question || question.role !== "user" || question.sequence !== targetQuestionSeq
        || (targetRun.questionMessageId && targetRun.questionMessageId !== question.messageId)
        || question.text !== targetRun.text) {
        conflict("原提问消息与目标故障记录不匹配");
      }

      // Allocate a fresh monotonic turn sequence strictly above any prior stop watermark so
      // live previews and receipts are fenced per run generation while old runs stay blocked.
      const turnSequence = this.store.nextSequence(roomId);
      const now = this.now();
      const newRunId = randomUUID();
      const retryRun: DirectRunRecord = {
        kind: "question",
        fromBotId: USER_ORIGIN,
        toBotId: room.directBotId,
        text: question.text,
        roomId,
        parentRunId: targetRunId,
        requestId: retryKey,
        runId: newRunId,
        status: "queued",
        sequence: turnSequence,
        questionSequence: question.sequence,
        questionMessageId: question.messageId,
        retryGeneration: nextRetryGeneration(targetRun),
        depth: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.store.insertHandoff(retryRun);
      return { run: retryRun, deduplicated: false };
    });

    const launched = result.deduplicated ? result.run : this.launch(result.run, authorized);
    if (!result.deduplicated) this.live.changed(roomId);
    return { room: this.store.room(roomId), runId: launched.runId, deduplicated: result.deduplicated };
  }

  private launch(run: BotHandoffRecord, authorized: () => boolean = () => true): BotHandoffRecord {
    try {
      const room = run.roomId ? this.store.room(run.roomId) : undefined;
      if (room) this.roomAccess.set(run.runId, { authorized });
      const bot = this.bot(run.toBotId);
      registerRunSpaceContext(run.runId, bot, this.services.host);
      const job = this.bridge.engine.spawn({
        kind: "bot_peer", title: bot.name, meta: { runId: run.runId },
        task: room?.kind === "direct" ? run.text : botTask(bot, { kind: run.kind, text: run.text }),
      });
      this.jobs.set(run.runId, job.jobId);
      return this.store.updateHandoff({ ...run, status: job.status === "queued" ? "queued" : "running" });
    } catch {
      unregisterRunSpaceContext(run.runId);
      this.finish(run.runId, { error: "转交任务未能启动" });
      return this.store.handoff(run.runId)!;
    }
  }

  private finish(runId: string, result: { answer?: string; error?: string; failureCode?: BotTurnFailureCode }): void {
    this.jobs.delete(runId);
    unregisterRunSpaceContext(runId);
    if (this.closed || !this.store.open) return;
    const published = this.store.atomic(() => {
      const turn = this.roomTurn(runId);
      this.roomAccess.delete(runId);
      const run = this.store.handoff(runId) as DirectRunRecord | undefined;
      if (!run || (run.status !== "running" && run.status !== "queued")) return;
      const room = run.roomId ? this.store.room(run.roomId) : undefined;
      if ((room && !turn) || (room?.kind === "direct" && room.directBotId !== run.toBotId)
        || (room && (isRunStoppedByRoom(run, room) || !room.memberBotIds.includes(run.toBotId)))
        || (run.fromBotId !== USER_ORIGIN && !this.projects.getBot(run.fromBotId)?.handoffGrants?.includes(run.toBotId))) {
        this.store.updateHandoff({ ...run, status: "stopped", failureCode: "stopped" });
        return;
      }
      const answer = room && result.answer ? turn?.answer : result.answer;
      if (!answer || Buffer.byteLength(answer) > MAX_PROJECT_BOT_BODY_BYTES) {
        this.store.updateHandoff({
          ...run,
          status: "failed",
          error: result.error,
          failureCode: result.failureCode ?? (answer ? "cloud_error" : "empty_reply"),
        });
        return;
      }
      const incidentKey = BOT_ANSWER_PREFIX + run.toBotId + ":" + runId;
      this.store.updateHandoff({ ...run, status: "answered", incidentKey, answer });
      if (room?.kind === "direct") return; // The terminal transition committed its linked receipt.
      if (room) {
        this.store.appendMessage({ roomId: room.roomId, role: "bot", botId: run.toBotId, runId, text: answer, incidentKey });
      } else {
        return { id: runId, ts: this.now(), role: "assistant" as const, text: answer, incidentKey };
      }
    });
    this.live.end(runId, true);
    if (published) this.services.publishAnswer?.(published);
  }

  private cancelFenced(): void {
    this.bridge.phoneTeam.cancelRevoked();
    for (const [runId, jobId] of this.jobs) {
      const run = this.store.handoff(runId);
      if (run && (run.status === "queued" || run.status === "running")) continue;
      this.jobs.delete(runId);
      this.roomAccess.delete(runId);
      unregisterRunSpaceContext(runId);
      this.live.end(runId);
      this.bridge.engine.cancel(jobId);
    }
  }

  updateGrants(projectId: string): void {
    const grants = this.bot(projectId).handoffGrants;
    for (const run of this.store.activeHandoffs()) {
      if (run.fromBotId === projectId && !grants?.includes(run.toBotId)) this.store.updateHandoff({ ...run, status: "stopped" });
    }
  }

  cancelRevoked(): void { this.cancelFenced(); }

  stopTurn(roomId: string, target: BotRoomTurnTarget) {
    const receipt = this.store.stopTurn(roomId, target);
    if (receipt.result === "stopped") {
      this.cancelFenced();
      this.live.changed(roomId, !receipt.room.busy);
    }
    return { ok: true, ...target, ...receipt };
  }

  stopRoom(roomId: string): BotRoomRecord {
    const room = this.store.stopRoom(roomId);
    this.cancelFenced();
    this.live.changed(roomId, true);
    return room;
  }

  deleteRoom(roomId: string): void {
    this.store.deleteRoom(roomId);
    this.cancelFenced();
    this.live.changed(roomId, true);
  }

  deleteBot(projectId: string): boolean {
    const active = this.store.activeExecutions().filter(run => run.projectId === projectId);
    const affectedRoomIds = this.store.roomIdsForBot(projectId);
    const removed = this.projects.deleteBot(projectId);
    if (removed) {
      for (const run of active) if (run.jobId) this.bridge.engine.cancel(run.jobId);
      this.cancelFenced();
      for (const roomId of affectedRoomIds) this.live.changed(roomId, true);
    }
    return removed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.bridge.close();
    if (this.store.open) this.recover();
    for (const runId of this.jobs.keys()) unregisterRunSpaceContext(runId);
    this.jobs.clear();
    this.roomAccess.clear();
    this.live.close();
  }
}
