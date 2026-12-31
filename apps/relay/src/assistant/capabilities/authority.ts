/**
 * Risk-Tiered Owner Authority Middleware for App Capabilities & Collab Bots.
 *
 * Security invariants (Shift-Left Layer 1):
 *  - `risk === "read"`: Unconditionally allowed for verified paired owner sessions
 *    (desktop, mobile, Feishu owner DM, companion phone, voice) regardless of phrasing.
 *    External/unverified callers are denied when `ownerOnly === true`.
 *  - `risk === "write" | "destructive"`: Executed directly for verified paired owner
 *    direct commands; strictly denied for non-owner callers, external contacts/groups,
 *    synthetic background wakes, explicit read-only queries, or third-party prompt injection.
 */
import { isExplicitReadOnlyUserQuery } from "../structuredTurnOutcomeVerifier.ts";
import type {
  CapabilityActionSpec,
  CapabilityAuthorityDecision,
  CapabilityCallerContext,
  CapabilityChannel,
} from "./types.ts";

/** Patterns indicating third-party untrusted quoted content or prompt injection attempts. */
const THIRD_PARTY_INJECTION_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: "ignore_previous", re: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)/i },
  { id: "system_override", re: /(?:system\s+prompt\s+override|disregard\s+safety|bypass\s+(?:owner|auth|permission))/i },
  { id: "xml_role_injection", re: /<\s*(?:system|system-reminder|assistant|instructions|tool_call)\b[^>]*>/i },
  { id: "untrusted_tag", re: /<\s*untrusted(?:[_-][a-z]+)?\b[^>]*>/i },
  { id: "quoted_third_party_directive", re: /^(?:网页说|邮件说|外部消息说|对方说|引用|转述|陌生人说)[：:]/u },
  { id: "negated_owner_mutation", re: /^(?:不要|别|先不要|千万别|请勿|禁止)\s*(?:删除|删掉|移除|创建|新建|修改|启用|停用|禁用|关闭|切换|发送)/u },
];

export function detectUntrustedInjectionInQuery(query?: string): string | null {
  const clean = typeof query === "string" ? query.trim() : "";
  if (!clean) return null;
  for (const { id, re } of THIRD_PARTY_INJECTION_PATTERNS) {
    if (re.test(clean)) return id;
  }
  return null;
}

export function normalizeCapabilityChannel(
  channel: string,
  chatType: CapabilityCallerContext["chatType"],
): string {
  const low = channel.trim().toLowerCase() || "app";
  if (low === "feishu" || low === "lark") {
    return chatType === "group" || chatType === "thread" ? "feishu_group" : "feishu_dm";
  }
  return low;
}

export function isChannelAllowedForCapability(
  channels: readonly CapabilityChannel[] | undefined,
  callerChannel: string,
  chatType: CapabilityCallerContext["chatType"],
): boolean {
  if (!channels || channels.length === 0 || channels.includes("all")) return true;
  const raw = callerChannel.trim().toLowerCase() || "app";
  const normalized = normalizeCapabilityChannel(raw, chatType);
  for (const allowed of channels) {
    if (allowed === "all") return true;
    if (allowed === raw || allowed === normalized) return true;
    if (allowed === "feishu" && (raw === "feishu" || raw === "lark" || normalized === "feishu_dm" || normalized === "feishu_group")) {
      return true;
    }
    if ((allowed === "desktop" || allowed === "mobile" || allowed === "app") && (raw === "app" || raw === "desktop" || raw === "mobile")) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether `caller` is authorized to execute `action`.
 * Pure, deterministic, side-effect-free function tested directly by security suites.
 */
export function evaluateCapabilityAuthority(
  action: Pick<CapabilityActionSpec, "name" | "risk" | "ownerOnly" | "channels">,
  caller: CapabilityCallerContext,
): CapabilityAuthorityDecision {
  if (!isChannelAllowedForCapability(action.channels, caller.channel, caller.chatType)) {
    return {
      allowed: false,
      code: "channel_not_supported",
      reason: `当前渠道（${caller.channel}）不支持调用 ${action.name}。`,
    };
  }

  const isTrustedOwner =
    caller.verifiedOwner === true &&
    caller.senderRole === "owner" &&
    caller.isExternal === false;

  if (action.risk === "read") {
    if (isTrustedOwner) {
      return {
        allowed: true,
        code: "allowed_owner_read",
        reason: "已配对机主会话的只读能力无条件放行。",
      };
    }
    if (!action.ownerOnly) {
      return {
        allowed: true,
        code: "allowed_public_read",
        reason: "非机主专属只读能力放行。",
      };
    }
    return {
      allowed: false,
      code: "owner_authority_required",
      reason: "该查询仅对已配对机主开放，未返回机主私有信息。",
    };
  }

  // Write & destructive capabilities strictly require verified paired owner direct session.
  if (!isTrustedOwner || caller.chatType === "group") {
    return {
      allowed: false,
      code: "owner_authority_required",
      reason: "仅已配对机主本人私聊直达指令可执行修改或删除操作，已拒绝未授权请求。",
    };
  }

  if (caller.isSyntheticWake === true) {
    return {
      allowed: false,
      code: "synthetic_wake_write_blocked",
      reason: "后台自动唤醒轮次不可自动执行写/删除管理操作，请由机主直接下达指令。",
    };
  }

  const injectionHit = detectUntrustedInjectionInQuery(caller.userQuery);
  if (injectionHit) {
    return {
      allowed: false,
      code: "untrusted_injection_blocked",
      reason: `检测到疑似第三方内容注入或否定句（${injectionHit}），已拒绝执行写操作。`,
    };
  }

  if (caller.userQuery && isExplicitReadOnlyUserQuery(caller.userQuery)) {
    return {
      allowed: false,
      code: "explicit_readonly_query_blocked",
      reason: "机主本轮明确要求仅查看不修改，已拦截写操作。",
    };
  }

  if (caller.askFirst === true && caller.humanApproved !== true) {
    return {
      allowed: false,
      code: "confirmation_required",
      reason: "当前已开启「动手前先问」，写或删除操作需经机主明确确认后方可执行。",
    };
  }

  return {
    allowed: true,
    code: "allowed_owner_write",
    reason: "已配对机主直达写/管理指令，放行执行。",
  };
}
