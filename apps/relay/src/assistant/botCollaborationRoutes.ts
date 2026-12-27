import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_DIRECT_ROOM_PATH, BOT_HANDOFFS_API_PREFIX, BOT_ROOMS_API_PREFIX,
  type BotHandoffRequest,
} from "@herdr-pocket/protocol";
import { forbidden, invalid, required } from "./botCollaborationProfile.ts";
import { MAX_PROJECT_BOT_BODY_BYTES } from "./botCollaborationRuntime.ts";
import { directRequestId } from "./roomContext.ts";
import type { ProjectBotRouteDeps } from "./projectBotRoutes.ts";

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
  const body = async () => {
    const payload = (await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {};
    if (typeof payload !== "object" || Array.isArray(payload)) invalid("请求内容必须是对象");
    if (scopeKeys.some(key => Object.hasOwn(payload, key))) invalid("身份由中继服务确认");
    return payload;
  };
  const ok = (data: unknown, status = 200): boolean => { sendJson(res, status, data); return true; };
  const badMethod = (): boolean => { sendError(res, 405, "bad_request", "method not allowed"); return true; };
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
  if (extra.length || (child && !id) || (action !== undefined && action !== "messages" && action !== "stop")) {
    sendError(res, 404, "not_found", "地址不存在");
    return true;
  }
  if (id && roomFilter !== undefined && roomFilter !== id) forbidden("房间标识不符");
  if (method === "GET" && action !== "stop") {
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
    return ok({ ok: true, deleted: true });
  }
  if (method !== "POST") return badMethod();
  const payload = await body();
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
  const reserved = ["role", "botId", "fromBotId", "runId", "incidentKey", "sequence",
    "senderType", "senderId", "senderName", "messageId", "id", "createdAt", "runStatus", "failureReason", "replyToMessageId"];
  if (reserved.some(key => Object.hasOwn(payload, key))) invalid("房间消息不能指定发送身份或序号");
  if (runtime.store.room(id).kind === "direct" && Object.keys(payload).some(key => key !== "text" && key !== "requestId")) {
    invalid("直聊只接受消息内容与请求标识");
  }
  const posted = runtime.postRoomMessage(id, payload.text as string, payload.requestId as string | undefined, deps.authorized);
  return ok(posted, posted.deduplicated ? 200 : 201);
}
