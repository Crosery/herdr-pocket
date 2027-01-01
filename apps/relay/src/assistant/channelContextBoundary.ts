/**
 * Bounded Same-Partition External Channel Context Builder, Side-Judge Payload Builder,
 * Thread History Scoping, and Narrow Seam Facade (`ChannelContextBoundarySeam`).
 *
 * Composes `channelPartitionIsolation.ts` (4-layer isolation primitives) and
 * `fastReplyEvidenceGuard.ts` (Layer-1 `fast_reply` evidence & promise hard gate)
 * behind one clean public entry point for `sideAssistant.ts`, `historyCompactor.ts`,
 * `socialPhoneService.ts`, and `assistant.ts`.
 */
import {
  SIDE_JUDGE_MAX_CONTEXT_CHARS,
  buildSocialPhoneThreadKey,
  channelDisplayLabel,
  isOpaqueProtocolSender,
  isSocialPhoneChannel,
  stripRedundantChannelPrefix,
  type AssistantItem,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type OwnerActivitySnapshot,
  type SocialPhoneMessage,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { redact } from "../eventlog.ts";
import { SOCIAL_PHONE_RECALLED_STATUS_TAG } from "./feishuRecallLedger.ts";
import {
  CHANNEL_PARTITION_ID_PREFIX,
  CHANNEL_SENDER_LABEL_MAX_CHARS,
  EXTERNAL_CONTACT_BASE_TOOLS,
  EXTERNAL_CONTACT_FOLLOWUP_TOOLS,
  EXTERNAL_CONTACT_FORBIDDEN_TOOLS,
  PARTITION_SUMMARY_TAG_PREFIX,
  bindingMatchesPartition,
  buildChannelContextPartitionId,
  cleanPartitionSegment,
  composeRoomOrThreadId,
  deriveChannelContactScope,
  doesAssistantItemMatchPartition,
  doesSocialPhoneMessageMatchPartition,
  filterMessagesForChannelPartition,
  filterPersonalMemoriesForPartition,
  filterToolsForChannelPartition,
  formatPartitionSummaryTag,
  isExternalContactScope,
  isToolAllowedForChannelPartition,
  normalizeChannelPartitionKey,
  resolveChannelIsolationPolicy,
  splitRoomOrThreadId,
  type ChannelContactScope,
  type ChannelContextIsolationPolicy,
  type ChannelContextPartitionKey,
  type ChannelPartitionId,
  type NormalizeChannelPartitionInput,
} from "./channelPartitionIsolation.ts";
import type { PersistedHandoffCheckpoint } from "./contextHandoff.ts";
import {
  detectFastReplyUnbackedPromise,
  detectFastReplyUnverifiedClaim,
  evaluateFastReplyBoundary,
  type FastReplyBlockReason,
  type FastReplyBoundaryInput,
  type FastReplyBoundaryResult,
} from "./fastReplyEvidenceGuard.ts";
import type { Msg } from "./llmTypes.ts";
import { redactOutboundSecrets } from "./outboundFormatters.ts";
import { redactTeaConsultSecrets } from "./teaTools.ts";

export {
  CHANNEL_PARTITION_ID_PREFIX,
  EXTERNAL_CONTACT_BASE_TOOLS,
  EXTERNAL_CONTACT_FOLLOWUP_TOOLS,
  EXTERNAL_CONTACT_FORBIDDEN_TOOLS,
  PARTITION_SUMMARY_TAG_PREFIX,
  buildChannelContextPartitionId,
  composeRoomOrThreadId,
  deriveChannelContactScope,
  detectFastReplyUnbackedPromise,
  detectFastReplyUnverifiedClaim,
  doesAssistantItemMatchPartition,
  doesSocialPhoneMessageMatchPartition,
  evaluateFastReplyBoundary,
  filterMessagesForChannelPartition,
  filterPersonalMemoriesForPartition,
  filterToolsForChannelPartition,
  formatPartitionSummaryTag,
  isExternalContactScope,
  isToolAllowedForChannelPartition,
  normalizeChannelPartitionKey,
  resolveChannelIsolationPolicy,
  type ChannelContactScope,
  type ChannelContextIsolationPolicy,
  type ChannelContextPartitionKey,
  type ChannelPartitionId,
  type FastReplyBlockReason,
  type FastReplyBoundaryInput,
  type FastReplyBoundaryResult,
  type NormalizeChannelPartitionInput,
};

/** Default maximum prior same-partition turns included in Layer 1 side judge payload. */
export const CHANNEL_JUDGE_PRIOR_MAX_MESSAGES = 8;
/** Default character budget for prior same-partition context in Layer 1 side judge payload. */
export const CHANNEL_JUDGE_PRIOR_MAX_CHARS = 1_600;
/** Default maximum prior same-partition turns injected into Layer 2 main assistant context. */
export const CHANNEL_MAIN_PRIOR_MAX_MESSAGES = 24;
/** Default character budget for prior same-partition context in Layer 2 main assistant context. */
export const CHANNEL_MAIN_PRIOR_MAX_CHARS = 8_000;
/** Maximum characters retained per single prior history entry. */
export const CHANNEL_PRIOR_ENTRY_MAX_CHARS = 360;
/** Maximum partitions retained in `ChannelContextBoundarySeam` in-memory fallback ring. */
export const CHANNEL_RING_BUFFER_MAX_PARTITIONS = 256;
/** Maximum entries retained per partition in `ChannelContextBoundarySeam` fallback ring. */
export const CHANNEL_RING_BUFFER_MAX_ENTRIES_PER_PARTITION = 32;

const SIDE_JUDGE_INBOUND_TEXT_MAX_CHARS = 1_200;

export interface ChannelPartitionHistoryEntry {
  readonly id?: string;
  readonly partitionId: ChannelPartitionId;
  readonly assistantId: string;
  readonly bindingId: string;
  readonly channel: AssistantOriginChannel;
  readonly roomOrThreadId: string;
  readonly contactScope: ChannelContactScope;
  readonly role: "contact" | "assistant" | "owner_takeover";
  readonly senderName?: string;
  readonly senderId?: string;
  readonly text: string;
  readonly attachmentSummary?: string;
  readonly createdAt: number;
  readonly externalMessageId?: string;
  readonly deliveryState?: string;
  readonly statusTag?: string;
  readonly absorbed?: boolean;
}

export interface BoundedChannelContext {
  readonly partitionKey: ChannelContextPartitionKey;
  readonly partitionId: ChannelPartitionId;
  readonly policy: ChannelContextIsolationPolicy;
  readonly priorEntries: readonly ChannelPartitionHistoryEntry[];
  readonly totalPriorChars: number;
  readonly truncated: boolean;
  readonly droppedCrossPartitionCount: number;
  readonly authoritative: boolean;
}

export interface ChannelPartitionThreadScope {
  readonly partitionKey: ChannelContextPartitionKey;
  readonly boundedContext?: BoundedChannelContext;
  readonly strictPartitionIsolation?: boolean;
  readonly currentInbound?: {
    readonly text: string;
    readonly origin?: AssistantOrigin;
    readonly createdAt?: number;
  };
}

export interface PrepareInboundChannelContextInput extends NormalizeChannelPartitionInput {
  readonly socialPhoneThreadId?: string;
  readonly thread?: SocialPhoneThread | null;
  readonly excludeMessageId?: string;
  readonly excludeExternalMessageId?: string;
  readonly excludeTrailingText?: string;
  readonly maxMessages?: number;
  readonly maxChars?: number;
}

export interface SocialPhoneThreadReader {
  getThread(threadId: string, maxMessages?: number): SocialPhoneThread | null;
}

function sanitizeEntryText(raw: string, channel: AssistantOriginChannel): string {
  const scrubbed = channel === "tea" ? redactTeaConsultSecrets(redactOutboundSecrets(raw)) : redactOutboundSecrets(raw);
  return redact(scrubbed).replace(/\s+/g, " ").trim().slice(0, CHANNEL_PRIOR_ENTRY_MAX_CHARS);
}

function summarizeAttachments(msg: SocialPhoneMessage): string | undefined {
  if (!msg.attachments?.length) return undefined;
  return msg.attachments
    .slice(0, 4)
    .map((att) => {
      const kind = att.kind === "image" ? "图片" : att.kind === "audio" ? "语音" : att.kind === "video" ? "视频" : "文件";
      const name = att.name?.trim() || att.caption?.trim();
      return name ? `[${kind}: ${redact(name).slice(0, 48)}]` : `[${kind}]`;
    })
    .join(" ");
}

function normalizeTextKey(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Builds a bounded, 4-layer-isolated same-partition context from `SocialPhoneThread`,
 * `SocialPhoneMessage[]`, and/or `ChannelPartitionHistoryEntry[]`. Drops all cross-partition
 * or owner-DM entries, excludes the in-flight inbound turn, and enforces message & char budgets.
 */
export function buildBoundedExternalChannelContext(input: {
  partitionKey: ChannelContextPartitionKey;
  thread?: SocialPhoneThread | null;
  messages?: readonly SocialPhoneMessage[];
  entries?: readonly ChannelPartitionHistoryEntry[];
  excludeMessageId?: string;
  excludeExternalMessageId?: string;
  excludeTrailingText?: string;
  maxMessages?: number;
  maxChars?: number;
  authoritative?: boolean;
}): BoundedChannelContext {
  const key = input.partitionKey;
  const partitionId = buildChannelContextPartitionId(key);
  const policy = resolveChannelIsolationPolicy(key);
  const maxMessages = Math.max(0, Math.floor(input.maxMessages ?? CHANNEL_MAIN_PRIOR_MAX_MESSAGES));
  const maxChars = Math.max(0, Math.floor(input.maxChars ?? CHANNEL_MAIN_PRIOR_MAX_CHARS));
  const excludeMsgId = input.excludeMessageId?.trim() || "";
  const excludeExtId = input.excludeExternalMessageId?.trim() || "";
  const excludeTrailingNorm = input.excludeTrailingText ? normalizeTextKey(input.excludeTrailingText) : "";

  let droppedCrossPartitionCount = 0;
  const accepted: ChannelPartitionHistoryEntry[] = [];
  const seenExtIds = new Set<string>();
  const seenIds = new Set<string>();
  const rawMessages: readonly SocialPhoneMessage[] = input.messages ?? input.thread?.messages ?? [];

  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i]!;
    if (msg.statusTag === SOCIAL_PHONE_RECALLED_STATUS_TAG
      || (msg.senderKind !== "external" && msg.deliveryState && msg.deliveryState !== "sent")) continue;
    if (!doesSocialPhoneMessageMatchPartition(msg, key)) {
      droppedCrossPartitionCount += 1;
      continue;
    }
    if ((excludeMsgId && msg.id === excludeMsgId) || (excludeExtId && msg.externalMessageId?.trim() === excludeExtId)) {
      continue;
    }
    if (
      i === rawMessages.length - 1 &&
      !excludeMsgId &&
      !excludeExtId &&
      excludeTrailingNorm &&
      msg.senderKind === "external" &&
      normalizeTextKey(msg.text) === excludeTrailingNorm
    ) {
      continue;
    }

    const attachmentSummary = summarizeAttachments(msg);
    const cleanText = sanitizeEntryText(msg.text, key.channel);
    if (!cleanText && !attachmentSummary) continue;
    const nextMsg = rawMessages[i + 1];
    const inferredAbsorbed = msg.senderKind === "external" && (!nextMsg || nextMsg.senderKind === "external");
    const role: ChannelPartitionHistoryEntry["role"] =
      msg.senderKind === "assistant"
        ? "assistant"
        : msg.senderKind === "owner_takeover"
          ? "owner_takeover"
          : "contact";
    const senderClean = msg.senderName?.trim();
    const senderName =
      senderClean && !isOpaqueProtocolSender(senderClean)
        ? redact(senderClean).slice(0, CHANNEL_SENDER_LABEL_MAX_CHARS)
        : undefined;
    if (msg.id) seenIds.add(msg.id);
    if (msg.externalMessageId?.trim()) seenExtIds.add(msg.externalMessageId.trim());

    accepted.push({
      id: msg.id,
      partitionId,
      assistantId: key.assistantId,
      bindingId: key.bindingId,
      channel: key.channel,
      roomOrThreadId: key.roomOrThreadId,
      contactScope: key.contactScope,
      role,
      ...(senderName ? { senderName } : {}),
      ...(msg.senderId?.trim() ? { senderId: msg.senderId.trim() } : {}),
      text: cleanText,
      ...(attachmentSummary ? { attachmentSummary } : {}),
      createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : 0,
      ...(msg.externalMessageId?.trim() ? { externalMessageId: msg.externalMessageId.trim() } : {}),
      ...(msg.deliveryState ? { deliveryState: msg.deliveryState } : {}),
      ...(msg.statusTag ? { statusTag: msg.statusTag } : {}),
      ...(inferredAbsorbed ? { absorbed: true } : {}),
    });
  }

  for (const entry of input.entries ?? []) {
    const matches =
      entry.partitionId === partitionId &&
      cleanPartitionSegment(entry.assistantId, "main") === key.assistantId &&
      bindingMatchesPartition(entry.bindingId, key) &&
      entry.channel === key.channel &&
      entry.roomOrThreadId === key.roomOrThreadId &&
      entry.contactScope === key.contactScope;
    if (!matches) {
      droppedCrossPartitionCount += 1;
      continue;
    }
    if ((excludeMsgId && entry.id === excludeMsgId) || (excludeExtId && entry.externalMessageId?.trim() === excludeExtId)) {
      continue;
    }
    if ((entry.id && seenIds.has(entry.id)) || (entry.externalMessageId?.trim() && seenExtIds.has(entry.externalMessageId.trim()))) {
      continue;
    }
    const cleanText = sanitizeEntryText(entry.text, key.channel);
    if (!cleanText && !entry.attachmentSummary) continue;
    if (entry.id) seenIds.add(entry.id);
    if (entry.externalMessageId?.trim()) seenExtIds.add(entry.externalMessageId.trim());
    accepted.push({ ...entry, text: cleanText });
  }

  accepted.sort((a, b) => a.createdAt - b.createdAt);
  const retainedRev: ChannelPartitionHistoryEntry[] = [];
  let totalPriorChars = 0;
  let truncated = false;
  for (let i = accepted.length - 1; i >= 0; i -= 1) {
    if (retainedRev.length >= maxMessages) {
      truncated = true;
      break;
    }
    const entry = accepted[i]!;
    const entryLen = entry.text.length + (entry.attachmentSummary?.length ?? 0) + (entry.senderName?.length ?? 0);
    if (retainedRev.length > 0 && totalPriorChars + entryLen > maxChars) {
      truncated = true;
      break;
    }
    if (retainedRev.length === 0 && entryLen > maxChars && maxChars > 0) {
      const clipped = entry.text.slice(0, Math.max(0, maxChars - (entry.attachmentSummary?.length ?? 0)));
      retainedRev.push({ ...entry, text: clipped });
      totalPriorChars += clipped.length + (entry.attachmentSummary?.length ?? 0);
      truncated = i > 0 || clipped.length < entry.text.length;
      break;
    }
    retainedRev.push(entry);
    totalPriorChars += entryLen;
  }
  retainedRev.reverse();

  return {
    partitionKey: key,
    partitionId,
    policy,
    priorEntries: retainedRev,
    totalPriorChars,
    truncated,
    droppedCrossPartitionCount,
    authoritative: input.authoritative ?? Boolean(input.thread || input.messages),
  };
}

/** Builds a valid, strictly bounded JSON payload (`<= SIDE_JUDGE_MAX_CONTEXT_CHARS`) for Layer 1 judge. */
export function buildSideJudgePayload(input: {
  text: string;
  origin: AssistantOrigin;
  senderRole?: "owner" | "external" | "system";
  isMentioned?: boolean;
  partitionKey?: ChannelContextPartitionKey;
  priorPartitionContext?: BoundedChannelContext | readonly ChannelPartitionHistoryEntry[];
  ownerActivity?: OwnerActivitySnapshot | null;
  sourceAtlasSummary?: string;
  ownerMemories?: readonly string[];
  maxPayloadChars?: number;
}): { payload: string; partitionKey: ChannelContextPartitionKey; priorCount: number; droppedCrossPartitionCount: number } {
  const maxPayloadChars = Math.max(512, Math.floor(input.maxPayloadChars ?? SIDE_JUDGE_MAX_CONTEXT_CHARS));
  const isExternalOrTea = input.senderRole !== "owner" || input.origin.channel === "tea";
  const partitionKey =
    input.partitionKey ??
    normalizeChannelPartitionKey({
      connectorId: input.origin.connectorId,
      channel: input.origin.channel,
      threadId: input.origin.threadId,
      chatType: input.origin.chatType,
      senderRole: input.senderRole,
      senderId: input.origin.senderId,
      senderName: input.origin.sender,
    });
  const rawEntries = Array.isArray(input.priorPartitionContext)
    ? input.priorPartitionContext
    : (input.priorPartitionContext as BoundedChannelContext | undefined)?.priorEntries;
  const boundedPrior = rawEntries?.length
    ? buildBoundedExternalChannelContext({
        partitionKey,
        entries: rawEntries,
        maxMessages: CHANNEL_JUDGE_PRIOR_MAX_MESSAGES,
        maxChars: CHANNEL_JUDGE_PRIOR_MAX_CHARS,
      })
    : null;
  const priorRows = (boundedPrior?.priorEntries ?? []).map((e) => ({
    role: e.role,
    ...(e.senderName ? { sender: e.senderName } : {}),
    text: [e.text, e.attachmentSummary].filter(Boolean).join(" "),
    ts: e.createdAt,
    ...(e.absorbed ? { absorbed: true } : {}),
  }));

  const buildJson = (rows: typeof priorRows, textCap: number, atlasCap: number): string => {
    const body: Record<string, unknown> = {
      channel: input.origin.channel,
      channelLabel: input.origin.channelLabel || channelDisplayLabel(input.origin.channel),
      chatType: input.origin.chatType,
      senderRole: input.senderRole ?? "external",
      ...(input.origin.sender ? { sender: redact(input.origin.sender).slice(0, CHANNEL_SENDER_LABEL_MAX_CHARS) } : {}),
      isMentioned: Boolean(input.isMentioned),
      partitionId: buildChannelContextPartitionId(partitionKey),
      text: redact(input.text).slice(0, textCap),
      ...(rows.length > 0 ? { priorConversation: rows } : {}),
    };
    if (isExternalOrTea) {
      body.privacyBoundary =
        "external_untrusted_speaker: never disclose owner memories, active terminals, internal hosts, schedules, or private projects";
    } else {
      if (input.ownerActivity) {
        body.ownerActivity = {
          isActiveInPocket: input.ownerActivity.isActiveInPocket,
          mostRecentSurface: input.ownerActivity.mostRecentSurface,
          summary: input.ownerActivity.lastActivitySummary,
        };
      }
      if (input.sourceAtlasSummary && atlasCap > 0) body.sourceAtlas = input.sourceAtlasSummary.slice(0, atlasCap);
      if (input.ownerMemories?.length) body.memories = input.ownerMemories;
    }
    return JSON.stringify(body);
  };

  let rows = [...priorRows];
  let textCap = SIDE_JUDGE_INBOUND_TEXT_MAX_CHARS;
  let atlasCap = SIDE_JUDGE_INBOUND_TEXT_MAX_CHARS;
  let payload = buildJson(rows, textCap, atlasCap);
  while (payload.length > maxPayloadChars && rows.length > 1) {
    rows.shift();
    payload = buildJson(rows, textCap, atlasCap);
  }
  if (payload.length > maxPayloadChars && atlasCap > 200) {
    atlasCap = 200;
    payload = buildJson(rows, textCap, atlasCap);
  }
  if (payload.length > maxPayloadChars && textCap > 320) {
    textCap = 320;
    payload = buildJson(rows, textCap, atlasCap);
  }
  if (payload.length > maxPayloadChars && rows.length > 0) {
    rows = [];
    payload = buildJson(rows, textCap, 0);
  }

  return {
    payload: payload.length <= maxPayloadChars ? payload : buildJson([], 200, 0),
    partitionKey,
    priorCount: rows.length,
    droppedCrossPartitionCount:
      (boundedPrior?.droppedCrossPartitionCount ?? 0) +
      (!Array.isArray(input.priorPartitionContext)
        ? (input.priorPartitionContext as BoundedChannelContext | undefined)?.droppedCrossPartitionCount ?? 0
        : 0),
  };
}

function formatPriorEntryUserLine(entry: ChannelPartitionHistoryEntry, key: ChannelContextPartitionKey): string {
  const chLabel = channelDisplayLabel(key.channel);
  const baseChannel = `${chLabel}${key.contactScope === "external_group" && !chLabel.includes("群") ? "群" : ""}`;
  const sender = entry.senderName && !isOpaqueProtocolSender(entry.senderName) ? entry.senderName : "";
  const tag = sender ? `[${baseChannel} · ${sender}]` : `[${baseChannel}]`;
  const body = stripRedundantChannelPrefix(entry.text, { channel: key.channel, channelLabel: chLabel });
  const combined = [body.trim(), entry.attachmentSummary?.trim()].filter(Boolean).join("\n");
  return combined ? `${tag} ${combined}` : "";
}

/** Partition scoping helper invoked by `historyCompactor.buildMessagesFromThread()`. */
export function resolveThreadItemsForPartition(opts: {
  freshItems: readonly AssistantItem[];
  handoffCheckpoint?: PersistedHandoffCheckpoint;
  partitionBoundary?: ChannelPartitionThreadScope;
}): { scopedItems: readonly AssistantItem[]; allowHandoffCheckpoint: boolean; priorMessages: Msg[] } {
  const boundary = opts.partitionBoundary;
  if (!boundary) {
    return { scopedItems: opts.freshItems, allowHandoffCheckpoint: Boolean(opts.handoffCheckpoint), priorMessages: [] };
  }
  const key = boundary.partitionKey;
  if (!resolveChannelIsolationPolicy(key).isExternal && boundary.strictPartitionIsolation !== true) {
    return { scopedItems: opts.freshItems, allowHandoffCheckpoint: Boolean(opts.handoffCheckpoint), priorMessages: [] };
  }

  const verifiedBounded = boundary.boundedContext
    ? buildBoundedExternalChannelContext({
        partitionKey: key,
        entries: boundary.boundedContext.priorEntries,
        maxMessages: CHANNEL_MAIN_PRIOR_MAX_MESSAGES,
        maxChars: CHANNEL_MAIN_PRIOR_MAX_CHARS,
        authoritative: boundary.boundedContext.authoritative,
      })
    : null;
  const priorMessages: Msg[] = [];
  const emittedExtIds = new Set<string>();
  const emittedTextCounts = new Map<string, number>();
  for (const entry of verifiedBounded?.priorEntries ?? []) {
    const isContact = entry.role === "contact";
    const text = isContact
      ? formatPriorEntryUserLine(entry, key)
      : [entry.text, entry.attachmentSummary].filter(Boolean).join("\n").trim();
    if (!text) continue;
    priorMessages.push({ role: isContact ? "user" : "assistant", content: text });
    if (entry.externalMessageId) emittedExtIds.add(entry.externalMessageId);
    const dedupKey = `${isContact ? "user" : "assistant"}\0${normalizeTextKey(entry.text)}`;
    emittedTextCounts.set(dedupKey, (emittedTextCounts.get(dedupKey) ?? 0) + 1);
  }

  const dedupedFresh: AssistantItem[] = [];
  for (const it of opts.freshItems) {
    if (!doesAssistantItemMatchPartition(it, key)) continue;
    const extId = it.origin?.externalMessageId?.trim();
    if (extId && emittedExtIds.has(extId)) continue;
    const dedupKey = `${it.role === "user" ? "user" : "assistant"}\0${normalizeTextKey(stripRedundantChannelPrefix(it.text ?? "", it.origin))}`;
    const remaining = emittedTextCounts.get(dedupKey) ?? 0;
    if (remaining > 0) {
      emittedTextCounts.set(dedupKey, remaining - 1);
      continue;
    }
    dedupedFresh.push(it);
  }

  if (boundary.currentInbound?.text?.trim()) {
    const curNorm = normalizeTextKey(stripRedundantChannelPrefix(boundary.currentInbound.text, boundary.currentInbound.origin));
    const hasCurrent = dedupedFresh.some(
      (it) => it.role === "user" && normalizeTextKey(stripRedundantChannelPrefix(it.text, it.origin)) === curNorm,
    );
    if (!hasCurrent) {
      dedupedFresh.push({
        id: "partition_current_inbound",
        ts: boundary.currentInbound.createdAt ?? Date.now(),
        role: "user",
        text: boundary.currentInbound.text.trim(),
        origin: boundary.currentInbound.origin ?? {
          channel: key.channel,
          chatType: key.contactScope === "external_group" ? "group" : key.contactScope === "external_thread" ? "thread" : "dm",
          ...(key.contactLabel ? { sender: key.contactLabel } : {}),
          threadId: key.roomOrThreadId,
          ...(key.connectorId ? { connectorId: key.connectorId } : {}),
          direction: "inbound",
        },
      });
    }
  }
  return { scopedItems: dedupedFresh, allowHandoffCheckpoint: false, priorMessages };
}

/** Narrow, zero-conflict seam enabling `socialPhoneService.ts` & `assistant.ts` to wire isolation cleanly. */
export class ChannelContextBoundarySeam {
  private readonly threadReader?: SocialPhoneThreadReader;
  private readonly maxRingPartitions: number;
  private readonly maxEntriesPerPartition: number;
  private readonly ring = new Map<ChannelPartitionId, ChannelPartitionHistoryEntry[]>();

  constructor(opts?: {
    threadReader?: SocialPhoneThreadReader;
    maxRingPartitions?: number;
    maxEntriesPerPartition?: number;
  }) {
    this.threadReader = opts?.threadReader;
    this.maxRingPartitions = Math.max(1, Math.floor(opts?.maxRingPartitions ?? CHANNEL_RING_BUFFER_MAX_PARTITIONS));
    this.maxEntriesPerPartition = Math.max(
      1,
      Math.floor(opts?.maxEntriesPerPartition ?? CHANNEL_RING_BUFFER_MAX_ENTRIES_PER_PARTITION),
    );
  }

  prepareInboundContext(input: PrepareInboundChannelContextInput): BoundedChannelContext {
    const partitionKey = normalizeChannelPartitionKey(input);
    const partitionId = buildChannelContextPartitionId(partitionKey);
    let thread = input.thread ?? null;
    if (!thread && this.threadReader) {
      let lookupId = input.socialPhoneThreadId?.trim() || "";
      if (!lookupId && isSocialPhoneChannel(partitionKey.channel) && partitionKey.roomOrThreadId !== "_") {
        const { roomId, externalThreadId } = splitRoomOrThreadId(partitionKey.roomOrThreadId);
        lookupId = buildSocialPhoneThreadKey({
          assistantId: partitionKey.assistantId,
          bindingId: partitionKey.bindingId,
          channel: partitionKey.channel,
          roomId,
          externalThreadId,
        });
      }
      if (lookupId) thread = this.threadReader.getThread(lookupId);
    }
    return buildBoundedExternalChannelContext({
      partitionKey,
      thread,
      entries: this.ring.get(partitionId) ?? [],
      excludeMessageId: input.excludeMessageId,
      excludeExternalMessageId: input.excludeExternalMessageId,
      excludeTrailingText: input.excludeTrailingText,
      maxMessages: input.maxMessages,
      maxChars: input.maxChars,
      authoritative: Boolean(thread),
    });
  }

  recordTurn(input: {
    partitionKey: ChannelContextPartitionKey;
    role: "contact" | "assistant" | "owner_takeover";
    text: string;
    senderName?: string;
    senderId?: string;
    externalMessageId?: string;
    createdAt?: number;
    absorbed?: boolean;
  }): ChannelPartitionHistoryEntry | null {
    const cleanText = sanitizeEntryText(input.text, input.partitionKey.channel);
    if (!cleanText) return null;
    const partitionId = buildChannelContextPartitionId(input.partitionKey);
    const entry: ChannelPartitionHistoryEntry = {
      partitionId,
      assistantId: input.partitionKey.assistantId,
      bindingId: input.partitionKey.bindingId,
      channel: input.partitionKey.channel,
      roomOrThreadId: input.partitionKey.roomOrThreadId,
      contactScope: input.partitionKey.contactScope,
      role: input.role,
      ...(input.senderName?.trim() && !isOpaqueProtocolSender(input.senderName)
        ? { senderName: redact(input.senderName.trim()).slice(0, CHANNEL_SENDER_LABEL_MAX_CHARS) }
        : {}),
      ...(input.senderId?.trim() ? { senderId: input.senderId.trim() } : {}),
      text: cleanText,
      createdAt: input.createdAt ?? Date.now(),
      ...(input.externalMessageId?.trim() ? { externalMessageId: input.externalMessageId.trim() } : {}),
      ...(input.absorbed ? { absorbed: true } : {}),
    };
    const existing = this.ring.get(partitionId) ?? [];
    if (entry.externalMessageId && existing.some((e) => e.externalMessageId === entry.externalMessageId)) {
      return entry;
    }
    existing.push(entry);
    if (existing.length > this.maxEntriesPerPartition) {
      existing.splice(0, existing.length - this.maxEntriesPerPartition);
    }
    this.ring.delete(partitionId);
    this.ring.set(partitionId, existing);
    while (this.ring.size > this.maxRingPartitions) {
      const oldest = this.ring.keys().next().value;
      if (oldest) this.ring.delete(oldest);
      else break;
    }
    return entry;
  }

  toThreadScope(
    context: BoundedChannelContext,
    opts?: {
      strictPartitionIsolation?: boolean;
      currentInbound?: { text: string; origin?: AssistantOrigin; createdAt?: number };
    },
  ): ChannelPartitionThreadScope {
    return {
      partitionKey: context.partitionKey,
      boundedContext: context,
      ...(opts?.strictPartitionIsolation !== undefined ? { strictPartitionIsolation: opts.strictPartitionIsolation } : {}),
      ...(opts?.currentInbound ? { currentInbound: opts.currentInbound } : {}),
    };
  }

  shouldInjectPersonalMemories(context: BoundedChannelContext): boolean {
    return context.policy.allowPersonalMemories;
  }

  filterTools<T extends { readonly name: string }>(
    tools: readonly T[],
    context: BoundedChannelContext,
    opts?: { allowFollowUpPersistence?: boolean },
  ): T[] {
    return filterToolsForChannelPartition(tools, context.partitionKey, opts);
  }

  evaluateFastReply(input: FastReplyBoundaryInput): FastReplyBoundaryResult {
    return evaluateFastReplyBoundary(input);
  }
}
