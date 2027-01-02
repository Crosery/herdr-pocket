/**
 * Server-side Feishu / Lark personal user-identity OpenAPI execution helpers.
 * - Read-only queries (`chats`, `messages`, `contacts`) work whenever personal OAuth is authorized.
 * - Outbound user-identity messages enforce a fail-closed human confirmation gate AND require
 *   explicit `read_write` authorization scope before any network call is attempted.
 */
import { randomUUID } from "node:crypto";
import { redactSecretPatterns } from "@herdr-pocket/protocol";
import type { ToolDef } from "./llmTypes.ts";
import {
  FEISHU_OAUTH_ALLOWED_API_HOSTS,
  FEISHU_OAUTH_API_BASE,
  FEISHU_OAUTH_HTTP_TIMEOUT_MS,
  pinFeishuHttpsHost,
  type FeishuUserAccessTokenResolved,
} from "./feishuUserOAuth.ts";

export const FEISHU_USER_DYNAMIC_TOOL_CATALOG: Readonly<Record<string, ToolDef>> = {
  connector_feishu_user_query: {
    name: "connector_feishu_user_query",
    description: "使用保险库加密的飞书个人只读授权令牌，查询用户本人的飞书会话列表、指定会话消息或联系人（凭据仅在中继运行时注入，永不回显明文）。",
    input_schema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: ["chats", "messages", "contacts"], description: "查询资源类型：chats（会话列表）、messages（会话消息）、contacts（联系人）" },
        chatId: { type: "string", description: "查询 messages 时必填的目标会话标识" },
        query: { type: "string", description: "可选联系人检索关键词" },
        pageSize: { type: "number", description: "返回条数上限（1~50）" },
        connectorId: { type: "string", description: "可选指定飞书连接 ID" },
      },
      required: ["resource"],
    },
  },
  connector_feishu_user_send: {
    name: "connector_feishu_user_send",
    description: "以用户个人身份向飞书同事或群聊发送消息（高风险外发写操作：系统层强制本人明确确认，且需个人授权具备读写权限）。",
    input_schema: {
      type: "object",
      properties: {
        receiveIdType: { type: "string", enum: ["open_id", "chat_id"], description: "接收方标识类型" },
        receiveId: { type: "string", description: "目标同事 open_id 或群聊 chat_id" },
        text: { type: "string", description: "待发送的纯文本消息内容" },
        connectorId: { type: "string", description: "可选指定飞书连接 ID" },
      },
      required: ["receiveIdType", "receiveId", "text"],
    },
  },
};

const FEISHU_USER_QUERY_DEFAULT_PAGE_SIZE = 20;
const FEISHU_USER_QUERY_MAX_PAGE_SIZE = 50;
const FEISHU_USER_ERROR_MAX_CHARS = 160;

function safeApiError(err: unknown, secret: string, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const clean = redactSecretPatterns(raw, [secret]).replace(/[\r\n]+/g, " ").trim();
  if (!clean || /secret|token|password|authorization/i.test(clean)) return fallback;
  return clean.slice(0, FEISHU_USER_ERROR_MAX_CHARS);
}

export interface FeishuUserReadOnlyQueryInput {
  resource: "chats" | "messages" | "contacts";
  chatId?: string;
  query?: string;
  pageSize?: number;
}

export interface FeishuUserReadOnlyQueryResult {
  ok: boolean;
  errorCode?: string;
  message?: string;
  items?: unknown[];
  source?: "user_oauth" | "bot_fallback";
  authGuidance?: string;
  authUrl?: string;
}

export interface FeishuUserSendResult {
  ok: boolean;
  requiresConfirmation?: boolean;
  errorCode?: string;
  message?: string;
  externalMessageId?: string;
}

/** Performs strictly read-only GET queries under the authorized user's personal OAuth token, with bot `listChats()` fallback for group discovery. */
export async function executeFeishuUserReadOnlyQuery(opts: {
  tokenInfo: FeishuUserAccessTokenResolved | null;
  input: FeishuUserReadOnlyQueryInput;
  fetchImpl?: typeof fetch;
  listBotChatsFallback?: (pageSize: number) => Promise<unknown[] | null>;
  authUrl?: string;
}): Promise<FeishuUserReadOnlyQueryResult> {
  const pageSize = Math.min(FEISHU_USER_QUERY_MAX_PAGE_SIZE, Math.max(1, Math.trunc(opts.input.pageSize ?? FEISHU_USER_QUERY_DEFAULT_PAGE_SIZE)));
  const authGuidance = opts.authUrl
    ? `请先打开飞书个人授权链接完成授权：${opts.authUrl}`
    : "请在 Atmamis「设置 → 飞书连接 → 个人身份授权」中点击一键扫码授权。";
  if (!opts.tokenInfo) {
    if (opts.input.resource === "chats" && typeof opts.listBotChatsFallback === "function") {
      try {
        const botChats = await opts.listBotChatsFallback(pageSize);
        if (Array.isArray(botChats)) {
          return {
            ok: true,
            source: "bot_fallback",
            items: botChats,
            message: "尚未完成飞书个人身份授权，已使用机器人身份返回机器人已加入的群聊列表；如需查看全部个人私聊或联系人，请先完成个人授权。",
            authGuidance,
            ...(opts.authUrl ? { authUrl: opts.authUrl } : {}),
          };
        }
      } catch {
        // Fall through to structured OAuth guidance error below.
      }
    }
    return {
      ok: false,
      errorCode: "user_oauth_required",
      message: `尚未完成飞书个人身份只读授权。${authGuidance}`,
      authGuidance,
      ...(opts.authUrl ? { authUrl: opts.authUrl } : {}),
    };
  }
  const base = FEISHU_OAUTH_API_BASE[opts.tokenInfo.region];
  let path: string;
  if (opts.input.resource === "chats") {
    path = `/open-apis/im/v1/chats?page_size=${pageSize}`;
  } else if (opts.input.resource === "messages") {
    const cid = (opts.input.chatId ?? "").trim();
    if (!cid) return { ok: false, errorCode: "missing_chat_id", message: "查询消息列表前请先指定目标会话。" };
    path = `/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(cid)}&page_size=${pageSize}`;
  } else {
    const q = (opts.input.query ?? "").trim();
    path = q
      ? `/open-apis/search/v1/user?query=${encodeURIComponent(q)}&page_size=${pageSize}`
      : `/open-apis/contact/v3/users?page_size=${pageSize}`;
  }
  const pinnedUrl = pinFeishuHttpsHost(`${base}${path}`, FEISHU_OAUTH_ALLOWED_API_HOSTS);
  if (!pinnedUrl) return { ok: false, errorCode: "untrusted_host", message: "飞书查询地址未通过安全域名校验。" };

  const fetchFn = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(pinnedUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${opts.tokenInfo.token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(FEISHU_OAUTH_HTTP_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as { code?: number; msg?: string; data?: { items?: unknown[]; users?: unknown[] } } | null;
    if (!res.ok || !json || (json.code !== undefined && json.code !== 0)) {
      return {
        ok: false,
        errorCode: `feishu_${json?.code ?? res.status}`,
        message: safeApiError(json?.msg, opts.tokenInfo.token, "飞书个人只读查询失败"),
      };
    }
    return { ok: true, source: "user_oauth", items: json.data?.items ?? json.data?.users ?? [] };
  } catch (err) {
    return { ok: false, errorCode: "network_error", message: safeApiError(err, opts.tokenInfo.token, "飞书个人只读查询网络异常") };
  }
}

/** Sends a message under personal identity ONLY when BOTH `humanConfirmed === true` AND `permissionMode === "read_write"`. */
export async function executeFeishuUserSendWithGuard(opts: {
  tokenInfo: FeishuUserAccessTokenResolved | null;
  receiveIdType: "open_id" | "chat_id";
  receiveId: string;
  text: string;
  humanConfirmed: boolean;
  fetchImpl?: typeof fetch;
}): Promise<FeishuUserSendResult> {
  if (opts.humanConfirmed !== true) {
    return {
      ok: false,
      requiresConfirmation: true,
      errorCode: "human_confirmation_required",
      message: "向同事或群聊发送飞书消息前，必须先经本人明确确认。",
    };
  }
  if (!opts.tokenInfo) {
    return { ok: false, errorCode: "user_oauth_required", message: "尚未完成飞书个人身份授权。" };
  }
  if (
    opts.tokenInfo.permissionMode !== "read_write" ||
    !opts.tokenInfo.grantedScopes.includes("im:message:send_as_user")
  ) {
    return {
      ok: false,
      errorCode: "read_only_scope",
      message: "当前飞书个人授权仅具备只读权限，无法代发消息；如需代发请切换为「读写（发送前确认）」后重新授权。",
    };
  }
  const cleanText = opts.text.trim();
  const target = opts.receiveId.trim();
  if (!cleanText || !target) return { ok: false, errorCode: "bad_request", message: "收件对象或消息内容不能为空。" };
  const pinnedUrl = pinFeishuHttpsHost(
    `${FEISHU_OAUTH_API_BASE[opts.tokenInfo.region]}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(opts.receiveIdType)}`,
    FEISHU_OAUTH_ALLOWED_API_HOSTS,
  );
  if (!pinnedUrl) return { ok: false, errorCode: "untrusted_host", message: "飞书发送地址未通过安全域名校验。" };
  const fetchFn = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(pinnedUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${opts.tokenInfo.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ receive_id: target, msg_type: "text", content: JSON.stringify({ text: cleanText }), uuid: randomUUID() }),
      redirect: "error",
      signal: AbortSignal.timeout(FEISHU_OAUTH_HTTP_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as { code?: number; msg?: string; data?: { message_id?: string } } | null;
    if (!res.ok || !json || (json.code !== undefined && json.code !== 0)) {
      return {
        ok: false,
        errorCode: `feishu_${json?.code ?? res.status}`,
        message: safeApiError(json?.msg, opts.tokenInfo.token, "飞书个人代发消息失败"),
      };
    }
    return { ok: true, ...(json.data?.message_id ? { externalMessageId: json.data.message_id } : {}) };
  } catch (err) {
    return { ok: false, errorCode: "network_error", message: safeApiError(err, opts.tokenInfo.token, "飞书个人代发消息网络异常") };
  }
}

export interface FeishuUserBridgeAdapter {
  queryUserReadOnly: (opts: FeishuUserReadOnlyQueryInput & { connectorId?: string }) => Promise<FeishuUserReadOnlyQueryResult>;
  sendUserMessageWithGuard: (opts: {
    connectorId?: string;
    receiveIdType: "open_id" | "chat_id";
    receiveId: string;
    text: string;
    humanConfirmed: boolean;
  }) => Promise<FeishuUserSendResult>;
}

/** Executes dynamic personal-identity Feishu tools (`connector_feishu_user_query` & `connector_feishu_user_send`). */
export async function executeFeishuUserDynamicTool(
  name: string,
  input: Record<string, unknown>,
  bridge: FeishuUserBridgeAdapter | null | undefined,
): Promise<{ out: string; step: string } | null> {
  if (name !== "connector_feishu_user_query" && name !== "connector_feishu_user_send") return null;
  if (!bridge) {
    return { out: JSON.stringify({ ok: false, errorCode: "bridge_unavailable", message: "当前中继未启用飞书通道。" }), step: "检查飞书通道" };
  }
  const connectorId = typeof input.connectorId === "string" && input.connectorId.trim() ? input.connectorId.trim() : undefined;
  if (name === "connector_feishu_user_query") {
    const resource = input.resource === "messages" || input.resource === "contacts" ? input.resource : "chats";
    const chatId = typeof input.chatId === "string" ? input.chatId.trim() : undefined;
    const query = typeof input.query === "string" ? input.query.trim() : undefined;
    const pageSize = typeof input.pageSize === "number" ? input.pageSize : undefined;
    const res = await bridge.queryUserReadOnly({ ...(connectorId ? { connectorId } : {}), resource, ...(chatId ? { chatId } : {}), ...(query ? { query } : {}), ...(pageSize ? { pageSize } : {}) });
    return { out: JSON.stringify(res), step: res.ok ? `已查询本人飞书${resource === "contacts" ? "联系人" : resource === "messages" ? "消息" : "会话"}` : "查询本人飞书受阻" };
  }
  const receiveIdType: "open_id" | "chat_id" = input.receiveIdType === "chat_id" ? "chat_id" : "open_id";
  const receiveId = typeof input.receiveId === "string" ? input.receiveId.trim() : "";
  const text = typeof input.text === "string" ? input.text : "";
  const humanConfirmed = input.humanConfirmed === true;
  const res = await bridge.sendUserMessageWithGuard({ ...(connectorId ? { connectorId } : {}), receiveIdType, receiveId, text, humanConfirmed });
  return { out: JSON.stringify(res), step: res.ok ? "已以本人身份发送飞书消息" : "等待本人确认飞书发送" };
}
