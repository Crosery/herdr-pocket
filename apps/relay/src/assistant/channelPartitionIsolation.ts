/**
 * Strong Channel Context Partitioning & Four-Layer Isolation Primitives.
 *
 * Encodes the four structural isolation invariants (Shift-Left Layer 1):
 *   (a) Contact / room / thread / binding / assistant partition key & strict matchers.
 *   (b) Zero owner private chat, other-channel owner DM, owner notice, or global handoff
 *       leakage into external contact turns.
 *   (c) Zero owner personal private memories on external contact sessions.
 *   (d) Strict contact-surface tool allowlist downgrade on external contact sessions.
 */
import {
  buildSocialPhoneThreadKey,
  isOpaqueProtocolSender,
  isSocialPhoneChannel,
  type AssistantItem,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type SocialPhoneMessage,
} from "@herdr-pocket/protocol";
import { HANDOFF_MESSAGE_PREFIX } from "./contextHandoff.ts";
import type { ContentBlock, Msg } from "./llmTypes.ts";

/** Canonical versioned prefix for serialized channel context partition IDs. */
export const CHANNEL_PARTITION_ID_PREFIX = "ccb:v1";
/** Marker stamped into partition-scoped rolling summaries so foreign summaries are rejected. */
export const PARTITION_SUMMARY_TAG_PREFIX = "[分区=";
/** Maximum redacted sender label length stored in partition metadata. */
export const CHANNEL_SENDER_LABEL_MAX_CHARS = 64;

/** Base minimal tools allowed when an external contact session escalates to main assistant. */
export const EXTERNAL_CONTACT_BASE_TOOLS: ReadonlySet<string> = new Set([
  "notify_owner",
  "list_social_channels",
  "search_tools",
]);

/** Additive-only follow-up persistence tools permitted on escalated external IM turns (never reads owner calendar). */
export const EXTERNAL_CONTACT_FOLLOWUP_TOOLS: ReadonlySet<string> = new Set([
  "set_reminder",
  "create_calendar_task",
]);

/** Explicit deny-list of owner-private tools that must NEVER be exposed to external contacts. */
export const EXTERNAL_CONTACT_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "recall_memories",
  "list_user_memory",
  "remember_about_user",
  "update_memory",
  "forget_about_user",
  "link_memories",
  "memory_rule_upsert",
  "memory_rule_list",
  "memory_profile_upsert",
  "memory_profile_list",
  "memory_daily_append",
  "memory_daily_consolidate",
  "read_file",
  "list_files",
  "read_agent",
  "list_agents",
  "list_devices",
  "send_to_agent",
  "create_agent",
  "close_agent",
  "interrupt_agent",
  "press_keys",
  "set_agent_model",
  "create_space",
  "herdr_do",
  "read_logs",
  "read_session",
  "list_sessions",
  "search_sessions",
  "resume_session",
  "inspect_workspace",
  "list_calendar_tasks",
  "list_reminders",
  "update_calendar_task",
  "batch_update_calendar_tasks",
  "delete_calendar_task",
  "cancel_reminder",
  "computer_devices",
  "computer_act",
  "run_action_chain",
  "action_chain",
  "browser_act",
  "browser_run",
  "browser_net",
  "reply_wechat",
  "reply_qq",
  "reply_feishu_dm",
  "reply_feishu_group",
  "reply_wecom",
  "reply_dingtalk",
  "connector_feishu_user_send",
  "usage",
  "costs",
  "quotas",
  "alerts",
  "app_capabilities_invoke",
]);

export type ChannelContactScope =
  | "owner_dm"
  | "external_dm"
  | "external_group"
  | "external_thread"
  | "tea_peer";

declare const CHANNEL_PARTITION_ID_BRAND: unique symbol;
export type ChannelPartitionId = string & { readonly [CHANNEL_PARTITION_ID_BRAND]: true };

export interface ChannelContextPartitionKey {
  readonly assistantId: string;
  readonly bindingId: string;
  readonly channel: AssistantOriginChannel;
  readonly roomOrThreadId: string;
  readonly contactScope: ChannelContactScope;
  /** Optional connectorId alias when `bindingId` differs from `origin.connectorId`. */
  readonly connectorId?: string;
  /** Optional human contact name for DM defense-in-depth checks (never sole identity). */
  readonly contactLabel?: string;
}

export interface ChannelContextIsolationPolicy {
  readonly contactScope: ChannelContactScope;
  readonly isExternal: boolean;
  readonly allowPersonalMemories: boolean;
  readonly allowOwnerPrivateHistory: boolean;
  readonly allowOwnerGlobalHandoff: boolean;
  readonly allowOwnerPresenceBoards: boolean;
  readonly allowCrossChannelRead: boolean;
  readonly toolAccessTier: "owner_full" | "external_restricted";
}

export interface NormalizeChannelPartitionInput {
  readonly assistantId?: string;
  readonly bindingId?: string;
  readonly connectorId?: string;
  readonly channel: AssistantOriginChannel;
  readonly roomId?: string;
  readonly roomOrThreadId?: string;
  readonly threadId?: string;
  readonly externalThreadId?: string;
  readonly chatType?: AssistantOrigin["chatType"];
  readonly senderRole?: "owner" | "external" | "system";
  readonly senderId?: string;
  readonly senderName?: string;
  readonly contactScope?: ChannelContactScope;
  readonly contactLabel?: string;
}

/** Derives canonical contact isolation scope from origin metadata and verified sender role. */
export function deriveChannelContactScope(
  origin: Pick<AssistantOrigin, "channel" | "chatType">,
  senderRole?: "owner" | "external" | "system",
): ChannelContactScope {
  if (origin.channel === "tea") return "tea_peer";
  if (senderRole === "owner" && origin.chatType === "dm") return "owner_dm";
  if (origin.chatType === "group") return "external_group";
  if (origin.chatType === "thread") return "external_thread";
  return "external_dm";
}

/** Returns true for any non-owner-DM contact surface that must obey strict 4-layer isolation. */
export function isExternalContactScope(scope: ChannelContactScope): boolean {
  return scope !== "owner_dm";
}

/** Returns the structural 4-layer isolation policy for a partition key or contact scope. */
export function resolveChannelIsolationPolicy(
  keyOrScope: ChannelContextPartitionKey | ChannelContactScope,
): ChannelContextIsolationPolicy {
  const contactScope = typeof keyOrScope === "string" ? keyOrScope : keyOrScope.contactScope;
  const isExternal = isExternalContactScope(contactScope);
  return {
    contactScope,
    isExternal,
    allowPersonalMemories: !isExternal,
    allowOwnerPrivateHistory: !isExternal,
    allowOwnerGlobalHandoff: !isExternal,
    allowOwnerPresenceBoards: !isExternal,
    allowCrossChannelRead: !isExternal,
    toolAccessTier: isExternal ? "external_restricted" : "owner_full",
  };
}

export function cleanPartitionSegment(value: string | undefined, fallback: string): string {
  return (typeof value === "string" ? value.trim() : "") || fallback;
}

/** Composes canonical `roomOrThreadId` without losing nested `externalThreadId` isolation. */
export function composeRoomOrThreadId(roomId?: string, externalThreadId?: string, fallbackId?: string): string {
  const encode = (s = "") => s.trim().replaceAll("%", "%25").replaceAll("#", "%23");
  const base = encode(roomId);
  const sub = encode(externalThreadId);
  return base && sub ? `${base}#${sub}` : base || sub || cleanPartitionSegment(fallbackId, "_");
}

export function splitRoomOrThreadId(roomOrThreadId: string): { roomId: string; externalThreadId?: string } {
  const decode = (s: string) => s.replaceAll("%23", "#").replaceAll("%25", "%");
  const idx = roomOrThreadId.indexOf("#");
  if (idx > 0 && idx < roomOrThreadId.length - 1) {
    return { roomId: decode(roomOrThreadId.slice(0, idx)), externalThreadId: decode(roomOrThreadId.slice(idx + 1)) };
  }
  return { roomId: decode(roomOrThreadId) };
}

/** Normalizes any inbound channel/origin descriptor into a canonical `ChannelContextPartitionKey`. */
export function normalizeChannelPartitionKey(input: NormalizeChannelPartitionInput): ChannelContextPartitionKey {
  const assistantId = cleanPartitionSegment(input.assistantId, "main");
  const connectorId = input.connectorId?.trim() || undefined;
  const bindingId = cleanPartitionSegment(input.bindingId ?? connectorId, "default");
  const contactScope =
    input.contactScope ??
    deriveChannelContactScope({ channel: input.channel, chatType: input.chatType ?? "dm" }, input.senderRole);
  const roomOrThreadId =
    input.roomOrThreadId?.trim() ||
    composeRoomOrThreadId(input.roomId ?? input.threadId, input.externalThreadId, input.senderId);
  const rawLabel = (input.contactLabel ?? input.senderName ?? "").trim();
  const contactLabel =
    rawLabel && !isOpaqueProtocolSender(rawLabel) ? rawLabel.slice(0, CHANNEL_SENDER_LABEL_MAX_CHARS) : undefined;
  return {
    assistantId,
    bindingId,
    channel: input.channel,
    roomOrThreadId,
    contactScope,
    ...(connectorId ? { connectorId } : {}),
    ...(contactLabel ? { contactLabel } : {}),
  };
}

/** Canonical, collision-free partition identifier encoding all five boundary dimensions. */
export function buildChannelContextPartitionId(key: ChannelContextPartitionKey): ChannelPartitionId {
  const seg = (s: string) => encodeURIComponent(s.trim() || "_");
  return [
    CHANNEL_PARTITION_ID_PREFIX,
    seg(key.assistantId || "main"),
    seg(key.bindingId || "default"),
    seg(key.channel),
    seg(key.roomOrThreadId || "_"),
    key.contactScope,
  ].join(":") as ChannelPartitionId;
}

export function bindingMatchesPartition(candidateBinding: string | undefined, key: ChannelContextPartitionKey): boolean {
  const cand = (candidateBinding ?? "").trim();
  if (!cand) return key.bindingId === "default";
  return cand === key.bindingId || Boolean(key.connectorId && cand === key.connectorId);
}

/** Verifies whether a `SocialPhoneMessage` strictly belongs to `key` (zero cross-binding/room/thread leakage). */
export function doesSocialPhoneMessageMatchPartition(
  msg: SocialPhoneMessage,
  key: ChannelContextPartitionKey,
): boolean {
  if (cleanPartitionSegment(msg.assistantId, "main") !== key.assistantId) return false;
  if (msg.channel !== key.channel || !bindingMatchesPartition(msg.bindingId, key) || key.roomOrThreadId === "_") {
    return false;
  }
  const { roomId, externalThreadId } = splitRoomOrThreadId(key.roomOrThreadId);
  if (msg.roomId.trim() !== roomId) return false;
  if (msg.threadId.startsWith("sp:") && isSocialPhoneChannel(key.channel)) {
    const expectedSocialKey = buildSocialPhoneThreadKey({
      assistantId: key.assistantId,
      bindingId: msg.bindingId || key.bindingId,
      channel: key.channel,
      roomId,
      externalThreadId,
    });
    return msg.threadId === expectedSocialKey;
  }
  return !externalThreadId || !msg.threadId || msg.threadId.includes(externalThreadId);
}

/** Verifies whether an `AssistantItem` strictly belongs to `key` (blocks owner DMs/notices on external scopes). */
export function doesAssistantItemMatchPartition(item: AssistantItem, key: ChannelContextPartitionKey): boolean {
  if (item.error) return false;
  const isExternal = isExternalContactScope(key.contactScope);
  if (isExternal && ((item.role !== "user" && item.role !== "assistant") || Boolean(item.action))) {
    return false;
  }
  const origin = item.origin;
  if (!origin || origin.channel !== key.channel || (isExternal && key.roomOrThreadId === "_")) return false;
  const itemConn = origin.connectorId?.trim();
  if (itemConn && key.bindingId !== "default" && !bindingMatchesPartition(itemConn, key)) return false;

  const { roomId } = splitRoomOrThreadId(key.roomOrThreadId);
  const itemThread = (origin.threadId ?? "").trim();
  const itemSenderId = (origin.senderId ?? "").trim();
  if (key.roomOrThreadId !== "_") {
    const matchedRoom =
      itemThread === key.roomOrThreadId ||
      itemThread === roomId ||
      (!itemThread && key.contactScope === "external_dm" && itemSenderId === roomId);
    if (!matchedRoom) return false;
  }
  if (key.contactScope === "external_group" && origin.chatType !== "group") return false;
  if (key.contactScope === "external_thread" && origin.chatType !== "thread") return false;
  if (key.contactScope === "external_dm") {
    if (origin.chatType && origin.chatType !== "dm") return false;
    if (item.role === "user" && !origin.sender?.trim() && !origin.senderId?.trim()) return false;
  }
  if (key.contactScope === "owner_dm") {
    if (origin.chatType && origin.chatType !== "dm") return false;
    if (item.role === "user" && origin.sender?.trim()) return false;
  }
  return true;
}

/** Invariant C: external contact sessions NEVER receive owner personal private memories. */
export function filterPersonalMemoriesForPartition<T>(
  memories: readonly T[],
  partition: ChannelContextPartitionKey | ChannelContactScope,
): T[] {
  return resolveChannelIsolationPolicy(partition).allowPersonalMemories ? [...memories] : [];
}

/** Invariant D: checks whether a tool may be exposed on the given channel partition. */
export function isToolAllowedForChannelPartition(
  toolName: string,
  partition: ChannelContextPartitionKey | ChannelContactScope,
  opts?: { allowFollowUpPersistence?: boolean },
): boolean {
  const policy = resolveChannelIsolationPolicy(partition);
  if (!policy.isExternal) return true;
  if (EXTERNAL_CONTACT_FORBIDDEN_TOOLS.has(toolName)) return false;
  if (EXTERNAL_CONTACT_BASE_TOOLS.has(toolName)) return true;
  const allowFollowUp = opts?.allowFollowUpPersistence ?? policy.contactScope !== "tea_peer";
  return allowFollowUp && EXTERNAL_CONTACT_FOLLOWUP_TOOLS.has(toolName);
}

/** Invariant D: strictly downgrades exposed tools for external contact sessions. */
export function filterToolsForChannelPartition<T extends { readonly name: string }>(
  tools: readonly T[],
  partition: ChannelContextPartitionKey | ChannelContactScope,
  opts?: { allowFollowUpPersistence?: boolean },
): T[] {
  const policy = resolveChannelIsolationPolicy(partition);
  if (!policy.isExternal) return [...tools];
  return tools.filter((t) => isToolAllowedForChannelPartition(t.name, policy.contactScope, opts));
}

const CHANNEL_TAG_PREFIX_RE = /^\s*(?:\[语音\]\s*)?\[(微信|QQ|飞书|企业微信|企微|钉钉|伙伴)(群)?(?:\s*·\s*([^\]]+))?\]/i;
const OWNER_NOTICE_PREFIX_RE = /^\s*（我主动告诉过你/;

function detectChannelFromTagPrefix(
  text: string,
): { channel: AssistantOriginChannel; isGroup: boolean; sender?: string } | null {
  const m = CHANNEL_TAG_PREFIX_RE.exec(text);
  if (!m) return null;
  const label = m[1]!.toLowerCase();
  const channel: AssistantOriginChannel =
    label === "微信"
      ? "wechat"
      : label === "qq"
        ? "qq"
        : label === "飞书"
          ? "feishu"
          : label === "企业微信" || label === "企微"
            ? "wecom"
            : label === "钉钉"
              ? "dingtalk"
              : "tea";
  return { channel, isGroup: Boolean(m[2]), sender: m[3]?.trim() };
}

function extractMsgText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join(" ");
}

/** Formats the partition identity tag stamped onto partition-scoped rolling compaction summaries. */
export function formatPartitionSummaryTag(key: ChannelContextPartitionKey): string {
  return `${PARTITION_SUMMARY_TAG_PREFIX}${buildChannelContextPartitionId(key)}]`;
}

/** Defense-in-depth wire-`Msg[]` partition filter used by `CrossTurnRollingCompactor`. */
export function filterMessagesForChannelPartition(
  messages: readonly Msg[],
  partitionKey: ChannelContextPartitionKey,
): Msg[] {
  if (!resolveChannelIsolationPolicy(partitionKey).isExternal) return [...messages];
  const expectedTag = formatPartitionSummaryTag(partitionKey);
  const out: Msg[] = [];
  let skipPairedAssistant = false;
  for (const msg of messages) {
    const txt = extractMsgText(msg.content).trim();
    if (msg.role === "user") {
      skipPairedAssistant = false;
      if (txt.startsWith(HANDOFF_MESSAGE_PREFIX) && !txt.includes(expectedTag)) {
        skipPairedAssistant = true;
        continue;
      }
      const tag = detectChannelFromTagPrefix(txt);
      if (tag) {
        const mismatch =
          tag.channel !== partitionKey.channel ||
          (partitionKey.contactScope === "external_group" && !tag.isGroup) ||
          (partitionKey.contactScope === "external_dm" &&
            (tag.isGroup || Boolean(partitionKey.contactLabel && tag.sender && tag.sender !== partitionKey.contactLabel)));
        if (mismatch) {
          skipPairedAssistant = true;
          continue;
        }
      }
      out.push(msg);
      continue;
    }
    if (skipPairedAssistant) {
      skipPairedAssistant = false;
      continue;
    }
    if (!OWNER_NOTICE_PREFIX_RE.test(txt)) out.push(msg);
  }
  return out;
}
