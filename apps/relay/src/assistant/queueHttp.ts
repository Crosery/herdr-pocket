/**
 * HTTP route handlers & strict request parsers for `/v1/assistant/queue` and queue-aware
 * `/v1/assistant/messages` submissions. Keeps `server.ts` slim and under ratchet limits.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_QUEUE_LIMITS,
  parseAssistantStopTarget,
  parseClientMessageId,
  validateAssistantUserText,
  type AssistantBusyMessageMode,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantSourceDevice,
  type AssistantStopResponse,
  type AssistantStopTarget,
  type Device,
} from "@herdr-pocket/protocol";
import { AssistantAttachmentError, type AssistantAttachmentStore } from "./attachments.ts";
import { ConfigError } from "./configContract.ts";
import { inlinePluginCredential } from "./pluginChatIntent.ts";
import {
  MailboxError,
  createQueuedUserItem,
  normalizeBusyMessageMode,
  type MailboxAsker,
  type MailboxChannel,
  type MailboxEntry,
  type MailboxListResult,
  type MailboxQueueAction,
  type TurnMailbox,
} from "./turnMailbox.ts";
import type { TurnSlots, TurnSlotsSnapshot } from "./turnSlots.ts";

export interface AssistantQueueController {
  readonly mailbox: TurnMailbox;
  readonly slots: TurnSlots;
  getBusyMessageMode: () => AssistantBusyMessageMode;
  isBusy: () => boolean;
  onDrainChannel: (channel: MailboxChannel) => void;
  onSteerNowEntry: (entry: MailboxEntry) => AssistantItem;
}

export interface AssistantQueueHttpContext {
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
}

export interface AssistantQueueActionResponse {
  ok: true;
  action?: MailboxQueueAction;
  busyMessageMode: AssistantBusyMessageMode;
  channel: MailboxChannel;
  paused: boolean;
  totalQueued: number;
  items: MailboxEntry[];
  slots: TurnSlotsSnapshot;
  entry?: MailboxEntry;
  item?: AssistantItem;
  deduplicated?: boolean;
  removed?: boolean;
  steered?: boolean;
  editId?: string;
  lockExpiresAt?: number;
}

export function buildAssistantQueueListResponse(
  ctrl: AssistantQueueController,
  query: { channel?: string; includeDone?: boolean; limit?: number } = {},
): AssistantQueueActionResponse {
  return { ok: true, busyMessageMode: ctrl.getBusyMessageMode(), ...ctrl.mailbox.list(query), slots: ctrl.slots.snapshot() };
}

function optionalStringField(body: Record<string, unknown>, key: string, label: string): string | undefined {
  const val = body[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") throw new MailboxError(400, "bad_request", `${label}必须是文字`);
  return val;
}

/** Shared POST /v1/assistant/queue dispatcher covering all 7 actions with strict type validation. */
export function dispatchAssistantQueueAction(
  ctrl: AssistantQueueController,
  body: Record<string, unknown>,
  ctx: AssistantQueueHttpContext = {},
): AssistantQueueActionResponse {
  const action = optionalStringField(body, "action", "操作类型")?.trim() ?? "";
  const busyMessageMode = ctrl.getBusyMessageMode();
  const build = (
    act: MailboxQueueAction,
    list: MailboxListResult,
    extra: Partial<AssistantQueueActionResponse> = {},
  ): AssistantQueueActionResponse => ({
    ok: true, action: act, busyMessageMode, ...list, slots: ctrl.slots.snapshot(), ...extra,
  });

  switch (action) {
    case "enqueue": {
      const res = ctrl.mailbox.enqueue({
        channel: optionalStringField(body, "channel", "队列通道"),
        text: optionalStringField(body, "text", "消息内容") ?? "",
        saveHash: optionalStringField(body, "saveHash", "幂等标识"),
        asker: ctx.asker,
        sourceDevice: ctx.sourceDevice,
        attachments: ctx.attachments,
        meta: body.meta as Record<string, unknown> | undefined,
      });
      if (res.entry.channel === "main" && !ctrl.mailbox.isPaused("main") && !ctrl.isBusy()) ctrl.onDrainChannel("main");
      return build("enqueue", ctrl.mailbox.list({ channel: res.entry.channel }), { entry: res.entry, deduplicated: res.deduplicated });
    }
    case "edit": {
      const id = optionalStringField(body, "id", "消息编号") ?? "";
      const text = optionalStringField(body, "text", "消息内容");
      const editId = optionalStringField(body, "editId", "编辑锁标识");
      const res = ctrl.mailbox.edit({
        id,
        ...(body.text !== undefined ? { text } : {}),
        ...(editId !== undefined ? { editId } : {}),
        ...(body.lock === true ? { lock: true } : {}),
        ...(body.release === true ? { release: true } : {}),
        ...(body.keepLock === true ? { keepLock: true } : {}),
        ...(ctx.attachments ? { attachments: ctx.attachments } : {}),
        ...(body.meta !== undefined ? { meta: body.meta as Record<string, unknown> } : {}),
      });
      if (res.entry.channel === "main" && !res.entry.editId && !ctrl.mailbox.isPaused("main") && !ctrl.isBusy()) {
        ctrl.onDrainChannel("main");
      }
      return build("edit", ctrl.mailbox.list({ channel: res.entry.channel }), {
        entry: res.entry,
        ...(res.editId ? { editId: res.editId } : {}),
        ...(res.lockExpiresAt !== undefined ? { lockExpiresAt: res.lockExpiresAt } : {}),
      });
    }
    case "reorder": {
      if (body.ids !== undefined && !Array.isArray(body.ids)) {
        throw new MailboxError(400, "bad_request", "排序列表必须是数组");
      }
      const list = ctrl.mailbox.reorder({
        channel: optionalStringField(body, "channel", "队列通道"),
        ids: Array.isArray(body.ids) ? (body.ids as string[]) : undefined,
        id: optionalStringField(body, "id", "消息编号"),
        toIndex: typeof body.toIndex === "number" ? body.toIndex : undefined,
      });
      return build("reorder", list);
    }
    case "remove": {
      const res = ctrl.mailbox.remove(optionalStringField(body, "id", "消息编号") ?? "", {
        editId: optionalStringField(body, "editId", "编辑锁标识"),
      });
      return build("remove", ctrl.mailbox.list({ channel: res.entry.channel }), { removed: true, entry: res.entry });
    }
    case "pause": {
      const res = ctrl.mailbox.pause(optionalStringField(body, "channel", "队列通道"));
      return build("pause", ctrl.mailbox.list({ channel: res.channel }));
    }
    case "resume": {
      const res = ctrl.mailbox.resume(optionalStringField(body, "channel", "队列通道"));
      if (res.channel === "main" && !ctrl.isBusy()) ctrl.onDrainChannel("main");
      return build("resume", ctrl.mailbox.list({ channel: res.channel }));
    }
    case "steer_now": {
      const { entry, alreadyHandled } = ctrl.mailbox.promoteForSteerNow({
        id: optionalStringField(body, "id", "消息编号"),
        text: optionalStringField(body, "text", "消息内容"),
        channel: optionalStringField(body, "channel", "队列通道"),
        editId: optionalStringField(body, "editId", "编辑锁标识"),
        saveHash: optionalStringField(body, "saveHash", "幂等标识"),
        asker: ctx.asker,
        sourceDevice: ctx.sourceDevice,
        attachments: ctx.attachments,
        meta: body.meta as Record<string, unknown> | undefined,
      });
      const item = alreadyHandled ? createQueuedUserItem(entry) : ctrl.onSteerNowEntry(entry);
      return build("steer_now", ctrl.mailbox.list({ channel: entry.channel }), {
        entry,
        item,
        steered: !alreadyHandled,
        ...(alreadyHandled ? { deduplicated: true } : {}),
      });
    }
    default:
      throw new MailboxError(400, "bad_request", "不支持的队列操作，请检查后重试");
  }
}

export const QUEUE_HTTP_MAX_BODY_BYTES = ASSISTANT_QUEUE_LIMITS.maxBodyBytes;

export interface QueueHttpAssistantFacade {
  listQueue(query?: { channel?: string; includeDone?: boolean; limit?: number }): AssistantQueueActionResponse;
  handleQueueAction(body: Record<string, unknown>, ctx?: AssistantQueueHttpContext): AssistantQueueActionResponse;
  findUserItemByClientMessageId?(clientMessageId: string): AssistantItem | undefined;
  stopActiveTurn?(reason?: "user_stopped" | "user_steered" | "thread_cleared" | "server_shutdown", target?: AssistantStopTarget): AssistantStopResponse;
  say(
    text: string,
    from?: { id: string; name: string },
    sourceDevice?: AssistantSourceDevice,
    attachments?: AssistantItemAttachment[],
    opts?: { busyMode?: AssistantBusyMessageMode; saveHash?: string; channel?: string; clientMessageId?: string },
  ): AssistantItem;
}

export interface QueueHttpDeps {
  req: IncomingMessage;
  res: ServerResponse;
  auth: Device | "admin";
  assistant: QueueHttpAssistantFacade;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  recheckViewer: () => void;
  resolveSourceDevice: (raw: unknown) => AssistantSourceDevice | undefined;
  onDirectItem?: (body: Record<string, unknown>, item: AssistantItem) => void;
}

export interface AssistantMessagesHttpDeps extends QueueHttpDeps {
  attachments: AssistantAttachmentStore;
}

function sendHttpError(
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(res, status, { error: { code, message } });
}

/** Strictly parses `?limit=` query param; rejects empty `""`, non-integers, and <= 0 values. */
export function parseStrictQueueLimit(searchParams: URLSearchParams): number | undefined {
  if (!searchParams.has("limit")) return undefined;
  const raw = searchParams.get("limit");
  if (raw === null || !/^\d+$/.test(raw.trim())) {
    throw new MailboxError(400, "bad_request", "limit 参数必须是正整数");
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new MailboxError(400, "bad_request", "limit 参数必须是正整数");
  }
  return parsed;
}

/** Strictly parses optional queue parameters on `POST /v1/assistant/messages`. */
export function parseMessageQueueOptions(body: Record<string, unknown>): {
  busyMode?: AssistantBusyMessageMode;
  saveHash?: string;
  channel?: string;
} | undefined {
  const rawBusy = body.busyMode !== undefined ? body.busyMode : body.busyMessageMode;
  let busyMode: AssistantBusyMessageMode | undefined;
  if (rawBusy !== undefined) {
    busyMode = normalizeBusyMessageMode(rawBusy);
    if (!busyMode) throw new MailboxError(400, "bad_request", "忙碌模式只能选择直接打断或排队等待");
  }
  let saveHash: string | undefined;
  if (body.saveHash !== undefined && body.saveHash !== null) {
    if (typeof body.saveHash !== "string") throw new MailboxError(400, "bad_request", "幂等标识必须是文字");
    if (body.saveHash.trim()) saveHash = body.saveHash.trim();
  }
  let channel: string | undefined;
  if (body.channel !== undefined && body.channel !== null) {
    if (typeof body.channel !== "string") throw new MailboxError(400, "bad_request", "队列通道名必须是文字");
    if (body.channel.trim()) channel = body.channel.trim();
  }
  if (!busyMode && !saveHash && !channel) return undefined;
  return {
    ...(busyMode ? { busyMode } : {}),
    ...(saveHash ? { saveHash } : {}),
    ...(channel ? { channel } : {}),
  };
}

/** Handles `GET /v1/assistant/queue` and `POST /v1/assistant/queue` with viewer recheck & 64 KiB body cap. */
export async function handleAssistantQueueHttp(deps: QueueHttpDeps): Promise<void> {
  const { req, res, auth, assistant, readJson, sendJson, recheckViewer, resolveSourceDevice } = deps;
  try {
    recheckViewer();
    if (req.method === "GET") {
      const q = new URL(req.url ?? "/", "http://relay").searchParams;
      const limit = parseStrictQueueLimit(q);
      const rawChannel = q.get("channel");
      const rawInc = q.get("includeDone");
      sendJson(
        res,
        200,
        assistant.listQueue({
          ...(rawChannel !== null && rawChannel !== "" ? { channel: rawChannel } : {}),
          includeDone: rawInc === "1" || rawInc === "true",
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
      return;
    }
    if (req.method === "POST") {
      const body = await readJson(req, QUEUE_HTTP_MAX_BODY_BYTES);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendHttpError(sendJson, res, 400, "bad_request", "请求内容格式无效或超出大小上限（最多 64 KB）");
        return;
      }
      recheckViewer();
      const asker = auth === "admin" ? { id: "admin", name: "admin" } : { id: auth.id, name: auth.name };
      const sourceDevice = resolveSourceDevice(body.sourceDevice);
      const result = assistant.handleQueueAction(body, { asker, sourceDevice });
      const itemForAuth =
        result.item ??
        (result.entry && (result.action === "enqueue" || result.action === "edit" || result.action === "steer_now")
          ? createQueuedUserItem(result.entry)
          : undefined);
      if (itemForAuth && deps.onDirectItem) {
        const directBody: Record<string, unknown> = { text: itemForAuth.text };
        if (body.channel !== undefined) directBody.channel = body.channel;
        if (body.saveHash !== undefined) directBody.saveHash = body.saveHash;
        if (body.sourceDevice !== undefined) directBody.sourceDevice = body.sourceDevice;
        deps.onDirectItem(directBody, itemForAuth);
      }
      sendJson(res, 200, result);
      return;
    }
    sendHttpError(sendJson, res, 405, "bad_request", "不支持的请求方式");
  } catch (err) {
    if (err instanceof MailboxError || err instanceof ConfigError) {
      sendHttpError(sendJson, res, err.status, err.code, err.message);
      return;
    }
    throw err;
  }
}

/** Handles `POST /v1/assistant/messages` including strict length guard, `clientMessageId` idempotency, and optional queue opts. */
export async function handleAssistantMessagesHttp(deps: AssistantMessagesHttpDeps): Promise<void> {
  const { req, res, auth, assistant, attachments, readJson, sendJson, resolveSourceDevice } = deps;
  const body = await readJson(req, ASSISTANT_ATTACHMENT_LIMITS.maxRequestBodyBytes);
  if (!body) {
    sendHttpError(sendJson, res, 400, "bad_request", "请求体格式无效或超过附件大小上限");
    return;
  }
  const textCheck = validateAssistantUserText(body.text, { maxChars: ASSISTANT_QUEUE_LIMITS.maxTextChars });
  if (!textCheck.ok) {
    sendHttpError(sendJson, res, 400, textCheck.code, textCheck.message);
    return;
  }
  const rawText = textCheck.text;
  const cidCheck = parseClientMessageId(body.clientMessageId);
  if (!cidCheck.ok) {
    sendHttpError(sendJson, res, 400, "bad_request", cidCheck.message);
    return;
  }
  const clientMessageId = cidCheck.value;
  if (inlinePluginCredential(rawText)) {
    sendHttpError(sendJson, res, 400, "bad_request", "不要把密钥发到聊天里，请使用插件详情的独立密钥框。");
    return;
  }
  if (body.images !== undefined && !Array.isArray(body.images)) {
    sendHttpError(sendJson, res, 400, "bad_request", "images 需要是数组");
    return;
  }
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    sendHttpError(sendJson, res, 400, "bad_request", "attachments 需要是数组");
    return;
  }
  const rawImages: unknown[] = [
    ...(Array.isArray(body.images) ? body.images : []),
    ...(Array.isArray(body.attachments) ? body.attachments : []),
  ];
  if (!rawText && rawImages.length === 0) {
    sendHttpError(sendJson, res, 400, "bad_request", "消息是空的");
    return;
  }
  let queueOpts: { busyMode?: AssistantBusyMessageMode; saveHash?: string; channel?: string; clientMessageId?: string } | undefined;
  try {
    deps.recheckViewer();
    queueOpts = parseMessageQueueOptions(body);
  } catch (err) {
    if (err instanceof MailboxError || err instanceof ConfigError) {
      sendHttpError(sendJson, res, err.status, err.code, err.message);
      return;
    }
    throw err;
  }
  // Idempotent retry check BEFORE saving attachments so a retried send never duplicates disk/SQLite images or re-runs LLM.
  if (clientMessageId) {
    const existing = assistant.findUserItemByClientMessageId?.(clientMessageId);
    if (existing) {
      sendJson(res, 200, { item: existing, deduplicated: true });
      return;
    }
  }
  let savedAttachments: AssistantItemAttachment[];
  try {
    savedAttachments = attachments.saveImageBatch(rawImages);
  } catch (err) {
    if (err instanceof AssistantAttachmentError || err instanceof ConfigError) {
      sendHttpError(sendJson, res, err.status, err.code, err.message);
      return;
    }
    throw err;
  }
  const asker = auth === "admin" ? { id: "admin", name: "admin" } : { id: auth.id, name: auth.name };
  const sourceDevice = resolveSourceDevice(body.sourceDevice);
  const sayOpts = clientMessageId ? { ...queueOpts, clientMessageId } : queueOpts;
  try {
    const item = assistant.say(rawText, asker, sourceDevice, savedAttachments.length > 0 ? savedAttachments : undefined, sayOpts);
    deps.onDirectItem?.(body, item);
    sendJson(res, 200, { item });
  } catch (err) {
    if (err instanceof MailboxError) {
      sendHttpError(sendJson, res, err.status, err.code, err.message);
      return;
    }
    throw err;
  }
}

export interface AssistantStopHttpDeps {
  req: IncomingMessage;
  res: ServerResponse;
  assistant: Pick<QueueHttpAssistantFacade, "stopActiveTurn">;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  recheckViewer: () => void;
}

/** Handles `POST /v1/assistant/stop` with optional `{ targetClientMessageId, targetItemId }` scoping. */
export async function handleAssistantStopHttp(deps: AssistantStopHttpDeps): Promise<void> {
  const { req, res, assistant, readJson, sendJson, recheckViewer } = deps;
  try {
    recheckViewer();
    const body = await readJson(req, 8 * 1024).catch(() => null);
    recheckViewer();
    const target = parseAssistantStopTarget(body);
    const result = assistant.stopActiveTurn?.("user_stopped", target) ?? { stopped: false, hadActiveTurn: false };
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    if (err instanceof ConfigError || err instanceof MailboxError) {
      sendHttpError(sendJson, res, err.status, err.code, err.message);
      return;
    }
    throw err;
  }
}
