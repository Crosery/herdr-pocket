import {
  PHONE_TEAM_PATH, type PhoneTeamCommand, ASSISTANT_ATTACHMENT_LIMITS, ASSISTANT_NEEDS_YOU_PATH, BOT_DIRECT_ROOM_PATH, BOT_HANDOFFS_API_PREFIX, BOT_ROOMS_API_PREFIX,
  BOT_ROOM_MEMBER_ERROR, botRoomRetryPath, collabBotHeader, type BotHandoffRequest,
} from "@herdr-pocket/protocol";
import { deleteCollabBot, readCollabSettings, saveCollabSettings } from "./collabBotSettings.ts";
import { botId, botIds, conflict, forbidden, invalid, required } from "./botCollaborationProfile.ts";
import { MAX_PROJECT_BOT_BODY_BYTES } from "./botCollaborationRuntime.ts";
import { directRequestId } from "./roomContext.ts";
import type { ProjectBotRouteDeps } from "./projectBotRouteDeps.ts";

function messageCursor(query: URLSearchParams) {
  const read = (key: string) => {
    const values = query.getAll(key);
    if (!values.length) return;
    if (values.length !== 1 || !/^\d+$/.test(values[0]!) || !Number.isSafeInteger(Number(values[0]))) invalid("消息序号无效");
    return Number(values[0]);
  };
  const before = read("beforeSequence");
  const after = read("afterSequence");
  if (before !== undefined && after !== undefined) invalid("一次只能向一个方向查询消息");
  return { before, after };
}

/** Delegated from the existing authenticated viewer/admin project router. */
export async function handleBotCollaborationRoutes(deps: ProjectBotRouteDeps): Promise<boolean> {
  const { path, req, res, sendJson, sendError, readJson } = deps;
  const runtime = deps.runtime.collaboration;
  const method = req.method;
  const rooms = path === BOT_ROOMS_API_PREFIX;
  const child = path.startsWith(BOT_ROOMS_API_PREFIX + "/");
  if (!rooms && !child && path !== ASSISTANT_NEEDS_YOU_PATH && path !== BOT_HANDOFFS_API_PREFIX) return false;
  if (!deps.authorized?.()) {
    sendError(res, 401, "unauthorized", "设备权限已失效");
    return true;
  }
  const query = new URL(req.url ?? path, "http://relay").searchParams;
  const scopeKeys = ["ownerScope", "owner_scope", "ownerId", "actorName", "botGeneration", "bot_generation"];
  if (scopeKeys.some(key => query.has(key))) invalid("身份由中继服务确认");
  const body = async (limit = MAX_PROJECT_BOT_BODY_BYTES) => {
    const payload = (await readJson(req, limit)) ?? {};
    if (typeof payload !== "object" || Array.isArray(payload)) invalid("请求内容必须是对象");
    if (scopeKeys.some(key => Object.hasOwn(payload, key))) invalid("身份由中继服务确认");
    return payload;
  };
  const ok = (data: unknown, status = 200): boolean => { sendJson(res, status, data); return true; };
  const badMethod = (): boolean => { sendError(res, 405, "bad_request", "method not allowed"); return true; };
  if (query.has("verifyDeleted")) {
    if (!rooms || method !== "GET" || query.size !== 1) invalid("请单独核对房间删除状态");
    const roomId = required(query.get("verifyDeleted"));
    return ok({ ok: true, roomId, deleted: runtime.store.isRoomDeleted(roomId) });
  }
  if (path === PHONE_TEAM_PATH) {
    const allowed = method === "GET" ? ["assistantId", "generationUid", "roomId", "before", "badges"] : ["assistantId", "generationUid"];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) invalid("请指定唯一的内部手机与会话");
    }
    const self = { id: botId(query.get("assistantId")), generationUid: query.get("generationUid") ?? undefined };
    const team = runtime.store.phoneTeam;
    if (method === "POST") return ok(team.command(self, await body() as unknown as PhoneTeamCommand));
    if (method !== "GET") return badMethod();
    const roomId = query.get("roomId");
    const before = query.get("before");
    if (query.has("badges")) {
      if (query.get("badges") !== "1" || roomId !== null || before !== null) invalid("请单独查询未读计数");
      return ok(team.badges(self));
    }
    if (before !== null && (!roomId || !/^\d+$/.test(before))) invalid("消息序号无效");
    return ok(roomId === null ? team.overview(self) : team.page(self, roomId, before === null ? undefined : Number(before)));
  }
  if (path === ASSISTANT_NEEDS_YOU_PATH) return method === "GET" ? ok(runtime.buildNeedsYouOverview()) : badMethod();
  const roomFilter = query.get("roomId") ?? undefined;
  const kind = query.get("kind");
  if (kind !== null && kind !== "direct" && kind !== "group") invalid("未知的房间类型");
  const filter = kind ?? (query.get("includeDirect") === "1" ? "all" : "group");
  const collectionGuard = (roomId: string) => {
    if (!child && filter !== "all" && runtime.store.room(roomId).kind !== filter) forbidden("房间类型不符");
  };
  if (path === BOT_DIRECT_ROOM_PATH) {
    if (method !== "POST") return badMethod();
    const payload = await body();
    if (roomFilter !== undefined || Object.keys(payload).some(key => key !== "botId")) invalid("直聊只需指定一位协作助理");
    return ok({ room: runtime.openDirectRoom(payload.botId as string) });
  }
  if (path.startsWith(BOT_DIRECT_ROOM_PATH + "/")) {
    const [rawId, section, ...rest] = path.slice(BOT_DIRECT_ROOM_PATH.length + 1).split("/");
    if (roomFilter !== undefined || rest.length) invalid("请指定一位协作助理");
    const projectId = botId(rawId);
    if (section === "profile") {
      if (method === "GET") return ok(readCollabSettings(deps.runtime, projectId));
      if (method === "PATCH") return ok(saveCollabSettings(deps.runtime, projectId, await body()));
      if (method === "DELETE") return ok(deleteCollabBot(deps.runtime, projectId, await body()));
      return badMethod();
    }
    if (section === "topics") {
      if (method === "GET") return ok({
        header: collabBotHeader(readCollabSettings(deps.runtime, projectId)),
        rooms: runtime.store.listRooms("direct", projectId),
      });
      if (method !== "POST") return badMethod();
      const payload = await body();
      if (Object.keys(payload).some(k => k !== "name")) invalid("请只提供话题名称");
      return ok({ room: runtime.store.openDirectRoom(projectId, MAX_PROJECT_BOT_BODY_BYTES, { name: required(payload.name) }) }, 201);
    }
    return badMethod();
  }
  if (path === BOT_HANDOFFS_API_PREFIX) {
    if (method === "GET") {
      if (roomFilter !== undefined) collectionGuard(roomFilter);
      const bot = query.get("botId");
      const handoffs = runtime.store.listHandoffs(roomFilter).filter(h => !bot || h.fromBotId === bot || h.toBotId === bot);
      return ok({ handoffs });
    }
    if (method === "POST") {
      const request = await body();
      if (roomFilter !== undefined && request.roomId !== roomFilter) forbidden("房间标识不符");
      // The runtime rebuilds the request from validated inputs; status, sequence and run ids never come from clients.
      return ok({ handoff: runtime.dispatchBotHandoff(request as unknown as BotHandoffRequest, deps.authorized) }, 201);
    }
    return badMethod();
  }
  const [id, action, ...extra] = child ? path.slice(BOT_ROOMS_API_PREFIX.length + 1).split("/") : [];
  if (id && action === "turn" && extra.length === 1 && extra[0] === "stop") {
    if (method !== "POST") return badMethod();
    const payload = await body();
    const { createdAt, requestId, sequence } = payload;
    if (query.size || Object.keys(payload).length !== 2 || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)) {
      invalid("请指定当前房间和轮次");
    }
    if (!deps.authorized?.()) forbidden("设备权限已失效");
    if (requestId !== undefined) return ok(runtime.stopTurn(id, { createdAt, requestId: directRequestId(requestId) }));
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1) invalid("当前轮次无效");
    return ok(runtime.stopTurn(id, { createdAt, sequence }));
  }
  if (id && action === "images" && extra.length === 1 && method === "GET") {
    if ((roomFilter && id !== roomFilter) || runtime.store.room(id).kind !== "direct") forbidden("无法读取该直聊图片");
    return ok(runtime.store.images.read(id, required(extra[0])));
  }
  const targeted = action === "member-messages" && method === "POST";
  const complete = action === "complete-messages" && method === "POST";
  if (extra.length || (child && !id) || (action !== undefined && action !== "messages" && !targeted && !complete && action !== "stop" && action !== "retry")) {
    sendError(res, 404, "not_found", "地址不存在");
    return true;
  }
  if (id && roomFilter !== undefined && roomFilter !== id) forbidden("房间标识不符");
  if (method === "GET" && action !== "stop" && action !== "retry") {
    const roomId = id ?? roomFilter;
    if (!roomId) return ok({ rooms: runtime.store.listRooms(filter) });
    collectionGuard(roomId);
    if (query.has("requestId")) {
      if (action !== "messages" || query.getAll("requestId").length !== 1 || query.has("beforeSequence") || query.has("afterSequence")) {
        invalid("请按单个请求标识查询消息");
      }
      const room = runtime.store.room(roomId);
      const key = room.kind === "direct" ? directRequestId(query.get("requestId")) : required(query.get("requestId"));
      const message = runtime.store.findMessage(roomId, key);
      return ok({ room, messages: message ? [message] : [], hasMore: false });
    }
    const page = runtime.store.messagePage(roomId, messageCursor(query), MAX_PROJECT_BOT_BODY_BYTES);
    if (action === "messages" && !query.has("beforeSequence")) page.liveReplies = runtime.liveReplies(page.room);
    // Preserve the legacy collection query but never reload every room on a single-room poll.
    return ok(child ? page : { rooms: runtime.store.listRooms(filter), ...page });
  }
  if (method === "DELETE" && !action) {
    const payload = await body();
    const roomId = required(id ?? roomFilter ?? payload.roomId);
    if (payload.roomId !== undefined && payload.roomId !== roomId) forbidden("房间标识不符");
    collectionGuard(roomId);
    runtime.deleteRoom(roomId);
    return ok({ ok: true, roomId, deleted: true });
  }
  if (method !== "POST") return badMethod();
  const direct = id && action === "messages" && runtime.store.room(id).kind === "direct";
  const payload = await body(direct ? ASSISTANT_ATTACHMENT_LIMITS.maxRequestBodyBytes : MAX_PROJECT_BOT_BODY_BYTES);
  if (rooms) {
    if ((payload.kind !== undefined && payload.kind !== "group") || payload.directBotId !== undefined) invalid("请使用直聊入口");
    return ok({ room: runtime.createRoom({
      name: payload.name as string, memberBotIds: payload.memberBotIds as string[],
      leadBotId: payload.leadBotId as string | undefined,
      replyMode: payload.replyMode as Parameters<typeof runtime.createRoom>[0]["replyMode"],
    }) }, 201);
  }
  if (!id || !action) return badMethod();
  if (payload.roomId !== undefined && payload.roomId !== id) forbidden("房间标识不符");
  if (action === "stop") return ok({ room: runtime.stopRoom(id) });
  if (action === "retry") {
    if (path !== botRoomRetryPath(id)) {
      sendError(res, 404, "not_found", "地址不存在");
      return true;
    }
    if (Object.keys(payload).some(key => key !== "requestId" && key !== "messageId" && key !== "runId")) {
      invalid("重试仅接受 requestId、messageId 与 runId");
    }
    const retried = runtime.retryDirectRoomMessage(
      id,
      {
        requestId: typeof payload.requestId === "string" ? payload.requestId : "",
        messageId: typeof payload.messageId === "string" ? payload.messageId : "",
        runId: typeof payload.runId === "string" ? payload.runId : "",
      },
      deps.authorized,
    );
    return ok({ room: retried.room, runId: retried.runId }, retried.deduplicated ? 200 : 202);
  }
  const reserved = ["role", "botId", "fromBotId", "runId", "incidentKey", "sequence",
    "senderType", "senderId", "senderName", "messageId", "id", "createdAt", "runStatus", "failureReason", "replyToMessageId"];
  if (reserved.some(key => Object.hasOwn(payload, key))) invalid("房间消息不能指定发送身份或序号");
  if (direct && Object.keys(payload).some(key => key !== "text" && key !== "requestId" && key !== "images")) {
    invalid("直聊只接受消息内容、图片与请求标识");
  }
  if (complete && runtime.store.room(id).kind !== "group") invalid("完整讨论只接受群消息");
  const named = targeted || (complete && payload.memberIds !== undefined);
  const memberIds = named ? botIds(payload.memberIds) : undefined;
  if (named) {
    if (!memberIds?.length || memberIds.length !== (payload.memberIds as unknown[]).length ||
        Object.keys(payload).some(k => !["text", "requestId", "memberIds"].includes(k))) invalid(BOT_ROOM_MEMBER_ERROR);
  } else if (payload.memberIds !== undefined || (!direct && typeof payload.text === "string" && /[@＠]\{/u.test(payload.text))) {
    invalid(BOT_ROOM_MEMBER_ERROR);
  }
  const post = () => runtime.postRoomMessage(id, payload.text as string, payload.requestId as string | undefined, deps.authorized, memberIds, complete);
  if (!direct && payload.images !== undefined) invalid("仅支持向指定助理发送图片");
  const requestId = direct ? directRequestId(payload.requestId) : undefined;
  const prior = requestId ? runtime.store.findMessage(id, requestId) : undefined;
  if (prior?.attachments?.length && payload.images === undefined) conflict("该请求标识已用于其他图片");
  const posted = payload.images === undefined ? post() : runtime.store.images.withUpload(id, requestId!, payload.images, prior, post);
  return ok(posted, posted.deduplicated ? 200 : 201);
}
