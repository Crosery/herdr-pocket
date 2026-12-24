/**
 * Server-side Feishu / Lark personal user-identity OpenAPI execution helpers.
 * - Read-only queries (`chats`, `messages`, `contacts`) work whenever personal OAuth is authorized.
 * - Outbound user-identity messages enforce a fail-closed human confirmation gate AND require
 *   explicit `read_write` authorization scope before any network call is attempted.
 */
import { randomUUID } from "node:crypto";
import { redactSecretPatterns } from "@herdr-pocket/protocol";
import {
  FEISHU_OAUTH_ALLOWED_API_HOSTS,
  FEISHU_OAUTH_API_BASE,
  FEISHU_OAUTH_HTTP_TIMEOUT_MS,
  pinFeishuHttpsHost,
  type FeishuUserAccessTokenResolved,
} from "./feishuUserOAuth.ts";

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
}

export interface FeishuUserSendResult {
  ok: boolean;
  requiresConfirmation?: boolean;
  errorCode?: string;
  message?: string;
  externalMessageId?: string;
}

/** Performs strictly read-only GET queries under the authorized user's personal OAuth token. */
export async function executeFeishuUserReadOnlyQuery(opts: {
  tokenInfo: FeishuUserAccessTokenResolved | null;
  input: FeishuUserReadOnlyQueryInput;
  fetchImpl?: typeof fetch;
}): Promise<FeishuUserReadOnlyQueryResult> {
  if (!opts.tokenInfo) {
    return { ok: false, errorCode: "user_oauth_required", message: "尚未完成飞书个人身份只读授权，请先点击授权链接或扫码完成授权。" };
  }
  const pageSize = Math.min(FEISHU_USER_QUERY_MAX_PAGE_SIZE, Math.max(1, Math.trunc(opts.input.pageSize ?? FEISHU_USER_QUERY_DEFAULT_PAGE_SIZE)));
  const base = FEISHU_OAUTH_API_BASE[opts.tokenInfo.region];
  let path: string;
  if (opts.input.resource === "chats") {
    path = `/open-apis/im/v1/chats?page_size=${pageSize}`;
  } else if (opts.input.resource === "messages") {
    const cid = (opts.input.chatId ?? "").trim();
    if (!cid) return { ok: false, errorCode: "missing_chat_id", message: "查询消息列表需要提供会话 ID（chatId）。" };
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
    return { ok: true, items: json.data?.items ?? json.data?.users ?? [] };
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
  if (opts.tokenInfo.permissionMode !== "read_write") {
    return {
      ok: false,
      errorCode: "read_only_scope",
      message: "当前飞书个人授权为只读模式，无法代发消息；如需代发请切换为「读写（发送前确认）」后重新授权。",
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
