/**
 * History serialization & atomic cross-turn context compaction (Shift-Left Locks #2 & #3).
 *
 * Lock #2 (`ModelHistoryEntry` + `SanitizedAssistantSpeech`):
 * - `asAssistantSpeech()` strips `[已查：...]`, `[操作 act_xxx：...]`, `(mem_xxx)`, and
 *   `[1跳联想]` contamination so internal telemetry logs NEVER enter `role: "assistant"`
 *   as few-shot examples, while preserving `legacyNoticeCompat` formatting for proactive notices.
 *
 * Lock #3 (`AtomicToolExchangeUnit` + `CrossTurnRollingCompactor`):
 * - Folds `assistant(tool_use)` + all corresponding `user(tool_result)` messages into
 *   indivisible `AtomicToolExchangeUnit`s so compaction can ONLY slice at unit boundaries,
 *   structurally preventing orphan `tool_use` / `tool_result` HTTP 400 errors.
 * - Triggers rolling summary at 80% context window (and 90% prompt-cache TTL pre-compaction),
 *   guarded by a 3-failure non-shrinking circuit breaker and a 160-char `<pocket_reply_language>`
 *   anchor quoting the owner's own recent phrasing.
 */
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  channelDisplayLabel,
  isOpaqueProtocolSender,
  stripRedundantChannelPrefix,
  type Agent,
  type AssistantAction,
  type AssistantItem,
  type AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { AssistantAttachmentStore } from "./attachments.ts";
import {
  buildChannelContextPartitionId, filterMessagesForChannelPartition, formatPartitionSummaryTag,
  resolveThreadItemsForPartition, type ChannelContextPartitionKey, type ChannelPartitionThreadScope,
} from "./channelContextBoundary.ts";
import {
  APPEND_ONLY_CONTEXT_HARD_CAP_CHARS,
  APPEND_ONLY_CONTEXT_HARD_CAP_ITEMS,
  HANDOFF_ACK_ASSISTANT_TEXT,
  HANDOFF_MESSAGE_PREFIX,
  estimateTextTokens,
  formatHandoffHeaderLine,
  scrubHandoffText,
  type PersistedHandoffCheckpoint,
} from "./contextHandoff.ts";
import type { ContentBlock, Msg } from "./llmTypes.ts";
import {
  buildReplyLanguageAnchor,
  stripInternalMemoryMarkers,
  type DynamicTurnContext,
} from "./promptCompiler.ts";
import { clip, oneLine } from "./speech.ts";

declare const CLEAN_SPEECH_BRAND: unique symbol;
export type SanitizedAssistantSpeech = string & { readonly [CLEAN_SPEECH_BRAND]: true };

export type ModelHistoryEntry =
  | { readonly kind: "user"; readonly content: string | ContentBlock[] }
  | { readonly kind: "assistant_speech"; readonly content: SanitizedAssistantSpeech }
  | {
      readonly kind: "tool_exchange";
      readonly call: Extract<ContentBlock, { type: "tool_use" }>;
      readonly result: Extract<ContentBlock, { type: "tool_result" }>;
    }
  | { readonly kind: "system_context"; readonly content: DynamicTurnContext };

export interface SingleMsgUnit {
  readonly kind: "single";
  readonly messages: readonly [Msg];
}

export interface AtomicToolExchangeUnit {
  readonly kind: "tool_exchange";
  readonly assistantMsg: Msg;
  readonly resultMsgs: readonly Msg[];
  readonly toolUseIds: readonly string[];
}

export type HistoryUnit = SingleMsgUnit | AtomicToolExchangeUnit;

/** Default rolling-summary trigger ratio (80% of context window). */
export const CROSS_TURN_COMPACTION_TRIGGER_RATIO = 0.8;
/** Prompt-cache TTL pre-compaction ratio (90% of cache TTL, e.g. 4.5m of 5m Anthropic ephemeral TTL). */
export const CACHE_TTL_PRECOMPACT_RATIO = 0.9;
/** Default Anthropic ephemeral prompt-cache TTL (5 minutes). */
export const DEFAULT_PROMPT_CACHE_TTL_MS = 5 * 60_000;
/** Minimum context utilization ratio before TTL-expiry pre-compaction activates. */
export const CACHE_TTL_PRECOMPACT_MIN_WINDOW_RATIO = 0.5;
/** Consecutive non-shrinking compactions allowed before tripping the circuit breaker open. */
export const COMPACTION_MAX_CONSECUTIVE_FAILURES = 3;
/** Minimum recent atomic units retained verbatim after cross-turn rolling compaction. */
export const COMPACTION_MIN_RETAINED_UNITS = 4;
/** Target summary max characters for rolled-up historical turns. */
export const ROLLING_SUMMARY_MAX_CHARS = 2_400;
/** Default user prompt cue attached alongside pure-image turns (no typed text). */
const DEFAULT_PURE_IMAGE_USER_PROMPT = "请查看我附带的图片并结合上下文回复。";

const TAGGED_MARKER_PREFIX_RE = /\[(?:已查[：:]|操作\s+act_)/g;
const CODE_SPAN_OR_FENCE_RE = /```[\s\S]*?```|`[^`\n]+`/g;

/** Removes `[已查：...]` and `[操作 act_...]` spans using balanced bracket scanning so nested `[...]` leave zero stray `]`. */
function stripBalancedTaggedBrackets(segment: string): string {
  let out = "";
  let cursor = 0;
  TAGGED_MARKER_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAGGED_MARKER_PREFIX_RE.exec(segment)) !== null) {
    const start = match.index;
    if (start < cursor) continue;
    out += segment.slice(cursor, start);
    let depth = 0;
    let end = start;
    while (end < segment.length) {
      const ch = segment[end];
      if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      } else if (ch === "\n" && depth > 0) {
        // Unclosed bracket on this line: stop before newline to avoid swallowing later paragraphs.
        break;
      }
      end += 1;
    }
    while (end < segment.length && (segment[end] === " " || segment[end] === "\t")) end += 1;
    cursor = end;
    TAGGED_MARKER_PREFIX_RE.lastIndex = cursor;
  }
  out += segment.slice(cursor);
  return out;
}

/**
 * Branded constructor for clean assistant speech entering `role: "assistant"`.
 * Protects fenced & inline backtick code spans verbatim while stripping internal tool
 * traces (`[已查：...]`, including nested brackets), action audit brackets (`[操作 act_xxx：...]`),
 * and internal memory markers (`(mem_xxx)`, `[1跳联想]`).
 */
export function asAssistantSpeech(
  raw: string,
  _opts?: { legacyNoticeCompat?: boolean },
): SanitizedAssistantSpeech {
  if (!raw) return "" as SanitizedAssistantSpeech;
  const codeSpans: string[] = [];
  const shielded = raw.replace(CODE_SPAN_OR_FENCE_RE, (span) => {
    const idx = codeSpans.push(span) - 1;
    return `\uE000CODE_SPAN_${idx}\uE001`;
  });
  let clean = stripBalancedTaggedBrackets(shielded);
  clean = stripInternalMemoryMarkers(clean);
  clean = clean.replace(/\uE000CODE_SPAN_(\d+)\uE001/g, (_all, i: string) => codeSpans[Number(i)] ?? "");
  clean = clean.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean as SanitizedAssistantSpeech;
}

/** Converts typed `ModelHistoryEntry[]` back into wire `Msg[]`, keeping system context out of assistant speech. */
export function serializeModelHistoryEntries(entries: readonly ModelHistoryEntry[]): Msg[] {
  const out: Msg[] = [];
  for (const entry of entries) {
    if (entry.kind === "user") {
      if (typeof entry.content === "string") pushUser(out, entry.content);
      else out.push({ role: "user", content: entry.content });
    } else if (entry.kind === "assistant_speech") {
      if (entry.content.trim()) pushAssistant(out, entry.content);
    } else if (entry.kind === "tool_exchange") {
      out.push({ role: "assistant", content: [entry.call] });
      out.push({ role: "user", content: [entry.result] });
    } else if (entry.kind === "system_context") {
      if (entry.content.trim()) pushUser(out, `[上下文说明]\n${entry.content}`);
    }
  }
  return out;
}

export function pushUser(out: Msg[], text: string): void {
  const last = out[out.length - 1];
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      last.content += `\n\n${text}`;
    } else {
      last.content.push({ type: "text", text });
    }
  } else {
    out.push({ role: "user", content: text });
  }
}

export function pushUserMultimodal(
  out: Msg[],
  text: string,
  images: ReadonlyArray<{ mimeType: string; data: string }>,
): void {
  const cleanText = text.trim();
  if (images.length === 0) {
    if (cleanText) pushUser(out, cleanText);
    return;
  }
  const blocks: ContentBlock[] = [{ type: "text", text: cleanText || DEFAULT_PURE_IMAGE_USER_PROMPT }];
  for (const img of images) {
    blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
  }
  const last = out[out.length - 1];
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      last.content = [{ type: "text", text: last.content }, ...blocks];
    } else {
      last.content.push(...blocks);
    }
  } else {
    out.push({ role: "user", content: blocks });
  }
}

export function pushAssistant(out: Msg[], text: string): void {
  const last = out[out.length - 1];
  if (last && last.role === "assistant" && typeof last.content === "string") last.content += `\n\n${text}`;
  else out.push({ role: "assistant", content: text });
}

export function formatActionStateLabel(s: AssistantAction["state"]): string {
  return {
    pending: "等确认",
    running: "执行中",
    done: "已完成",
    cancelled: "已取消",
    failed: "失败",
    expired: "已作废",
    outcome_unknown: "结果未知",
  }[s];
}

export function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

export function latestUserMessageText(messages: readonly Msg[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") {
      const cleaned = m.content.trim();
      if (cleaned && cleaned !== "[以下是此前的聊天记录。]") return cleaned;
    } else if (Array.isArray(m.content)) {
      const text = m.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join(" ")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

/** Formats a compact channel/sender attribution prefix strictly for LLM history serialization. */
export function formatUserOriginTagForLlm(origin: AssistantOrigin | undefined): string {
  if (!origin || origin.channel === "app") return "";
  const rawLabel = origin.channelLabel?.trim();
  const chLabel = rawLabel && !isOpaqueProtocolSender(rawLabel) ? rawLabel : channelDisplayLabel(origin.channel);
  const groupSuffix = origin.chatType === "group" && !chLabel.includes("群") ? "群" : "";
  const baseChannel = `${chLabel}${groupSuffix}`;
  const rawSender = origin.sender?.trim();
  const cleanSender =
    rawSender &&
    !isOpaqueProtocolSender(rawSender) &&
    rawSender !== baseChannel &&
    rawSender !== `${baseChannel}聊` &&
    rawSender !== chLabel
      ? rawSender
      : "";
  return cleanSender ? `[${baseChannel} · ${cleanSender}]` : `[${baseChannel}]`;
}

/** Formats a proactive notice item in legacy-compatible form so owner follow-up pronouns resolve cleanly. */
export function formatNoticeLineForHistory(
  it: AssistantItem,
  agents: readonly Agent[],
  handleOf: (a: Agent) => string,
): SanitizedAssistantSpeech {
  const n = it.notice;
  if (!n) return asAssistantSpeech(`（我主动告诉过你）${it.text}`, { legacyNoticeCompat: true });
  const a = n.agent ? agents.find((x) => x.key === n.agent) : undefined;
  const handle = a ? handleOf(a) : n.title.split(" · ")[0];
  const content = [n.body, n.details].filter(Boolean).join("\n") || it.text;
  const raw = n.agent
    ? `（我主动告诉过你，关于 ${handle}，key=${n.agent}）${content}`
    : `（我主动告诉过你）${content}`;
  return asAssistantSpeech(raw, { legacyNoticeCompat: true });
}

/**
 * Converts persisted thread items into clean LLM history `Msg[]`:
 * - Purges `[已查：...]` and `[操作 act_xxx：...]` contamination from `role: "assistant"`.
 * - Preserves append-only KV-cache prefix from `handoffCheckpoint.anchorItemId`.
 * - Preserves `legacyNoticeCompat` notice formatting for owner follow-up resolution.
 */
export function buildMessagesFromThread(opts: {
  freshItems: readonly AssistantItem[];
  explicitLimit?: number;
  handoffCheckpoint?: PersistedHandoffCheckpoint;
  attachments?: AssistantAttachmentStore;
  agents: readonly Agent[];
  handleOf: (a: Agent) => string;
  /** Optional channel/contact partition boundary isolating external sessions & injecting bounded same-partition prior turns. */
  partitionBoundary?: ChannelPartitionThreadScope;
}): Msg[] {
  const { freshItems, explicitLimit, handoffCheckpoint, attachments, agents, handleOf, partitionBoundary } = opts;
  const scoped = resolveThreadItemsForPartition({ freshItems, handoffCheckpoint, partitionBoundary });
  const scopedItems = scoped.scopedItems;
  const out: Msg[] = [];
  for (const pm of scoped.priorMessages) {
    const contentText = typeof pm.content === "string" ? pm.content : textOf(pm.content);
    if (pm.role === "user") pushUser(out, contentText); else pushAssistant(out, contentText);
  }
  let sourceItems: readonly AssistantItem[];

  if (typeof explicitLimit === "number" && Number.isFinite(explicitLimit) && explicitLimit > 0) {
    sourceItems = scopedItems.slice(-Math.floor(explicitLimit));
  } else {
    sourceItems = scopedItems;
    if (scoped.allowHandoffCheckpoint && handoffCheckpoint && scopedItems.length > 0) {
      let sliceFrom = -1;
      if (handoffCheckpoint.anchorItemId) {
        const idx = scopedItems.findIndex((i) => i.id === handoffCheckpoint.anchorItemId);
        if (idx >= 0) sliceFrom = idx + 1;
      }
      if (sliceFrom < 0) {
        const idx = scopedItems.findIndex((i) => i.ts > handoffCheckpoint.anchorTs);
        if (idx >= 0) sliceFrom = idx;
        else if (scopedItems.every((i) => i.ts <= handoffCheckpoint.anchorTs)) sliceFrom = scopedItems.length;
      }
      if (sliceFrom >= 0) {
        out.push({ role: "user", content: `${formatHandoffHeaderLine(handoffCheckpoint.usagePct, handoffCheckpoint.emergency)}\n${handoffCheckpoint.summary}` });
        out.push({ role: "assistant", content: HANDOFF_ACK_ASSISTANT_TEXT });
        sourceItems = scopedItems.slice(sliceFrom);
      }
    }
    if (sourceItems.length > APPEND_ONLY_CONTEXT_HARD_CAP_ITEMS) {
      sourceItems = sourceItems.slice(-APPEND_ONLY_CONTEXT_HARD_CAP_ITEMS);
    }
    let totalChars = 0;
    let startIdx = sourceItems.length;
    while (startIdx > 0) {
      const nextLen = (sourceItems[startIdx - 1]!.text ?? "").length;
      if (totalChars + nextLen > APPEND_ONLY_CONTEXT_HARD_CAP_CHARS && startIdx < sourceItems.length) {
        break;
      }
      totalChars += nextLen;
      startIdx -= 1;
    }
    if (startIdx > 0) {
      sourceItems = sourceItems.slice(startIdx);
    }
  }

  let lastNonUserIdx = -1;
  for (let idx = sourceItems.length - 1; idx >= 0; idx -= 1) {
    const candidate = sourceItems[idx]!;
    if (!candidate.error && candidate.role !== "user") {
      lastNonUserIdx = idx;
      break;
    }
  }

  let loadedTurnImages = 0;
  let skippedErrorSinceLastAssistant = false;
  for (let idx = 0; idx < sourceItems.length; idx += 1) {
    const it = sourceItems[idx]!;
    if (it.error) {
      skippedErrorSinceLastAssistant = true;
      continue;
    }
    if (it.role === "user") {
      // Never merge an earlier unanswered/timed-out/silent user turn into the current turn's `role: "user"` message:
      // preserve history while keeping `messages[last]` strictly bound to the current turn's instruction.
      if (out.length > 0 && out[out.length - 1]!.role === "user") {
        out.push({
          role: "assistant",
          content: skippedErrorSinceLastAssistant ? "（上一轮回复超时或失败，未完成）" : "（上一轮未回复）",
        });
      }
      skippedErrorSinceLastAssistant = false;
      const originTag = formatUserOriginTagForLlm(it.origin);
      const bodyForLlm = originTag ? stripRedundantChannelPrefix(it.text, it.origin) : it.text;
      const withOrigin = originTag ? `${originTag} ${bodyForLlm}` : bodyForLlm;
      const baseText = it.via === "voice" ? `[语音] ${withOrigin}` : withOrigin;
      const imageAtts = (it.attachments ?? []).filter((a) => a.kind === "image");
      const isCurrentUserTurn = idx > lastNonUserIdx;
      if (isCurrentUserTurn && imageAtts.length > 0 && attachments) {
        const loaded: Array<{ mimeType: string; data: string }> = [];
        const unavailableNames: string[] = [];
        for (const att of imageAtts) {
          if (loadedTurnImages >= ASSISTANT_ATTACHMENT_LIMITS.maxImages) break;
          const img = attachments.readImageBase64(att.id);
          if (img) {
            loaded.push(img);
            loadedTurnImages += 1;
          } else {
            unavailableNames.push(att.name);
          }
        }
        const suffix =
          unavailableNames.length > 0 ? `[部分附带图片暂不可读取：${unavailableNames.join("、")}]` : "";
        const combinedText = [baseText.trim(), suffix].filter(Boolean).join("\n");
        pushUserMultimodal(out, combinedText, loaded);
      } else if (imageAtts.length > 0) {
        const names = imageAtts.map((a) => a.name).join("、");
        const historicalNote = `[此前附带图片：${names}]`;
        const combinedText = [baseText.trim(), historicalNote].filter(Boolean).join("\n");
        pushUser(out, combinedText);
      } else if (baseText.trim()) {
        pushUser(out, baseText);
      }
    } else if (it.role === "notice") {
      skippedErrorSinceLastAssistant = false;
      pushAssistant(out, formatNoticeLineForHistory(it, agents, handleOf));
    } else if (it.action) {
      // Never inject `[操作 act_xxx：...]` telemetry brackets into `role: "assistant"`.
      const cleanSpeech = it.text ? asAssistantSpeech(it.text) : ("" as SanitizedAssistantSpeech);
      if (cleanSpeech) {
        skippedErrorSinceLastAssistant = false;
        pushAssistant(out, cleanSpeech);
      }
    } else if (it.text) {
      // Never prepend `[已查：...]` step telemetry into `role: "assistant"`.
      const cleanSpeech = asAssistantSpeech(it.text);
      const genImages = (it.attachments ?? []).filter((a) => a.kind === "image" && a.id.startsWith("med_"));
      const mediaNote = genImages.length > 0 ? `（已生成图片编号：${genImages.map((a) => a.id).join("、")}）` : "";
      const combined = [cleanSpeech, mediaNote].filter(Boolean).join("\n") as SanitizedAssistantSpeech;
      if (combined) {
        skippedErrorSinceLastAssistant = false;
        pushAssistant(out, combined);
      }
    }
  }

  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: "[以下是此前的聊天记录。]" });
  if (!out.length) out.push({ role: "user", content: "你好" });
  return out;
}

function extractToolUseIds(msg: Msg): string[] {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const blk of msg.content) {
    if (blk.type === "tool_use" && blk.id) ids.push(blk.id);
  }
  return ids;
}

function hasMatchingToolResult(msg: Msg, expectedIds: ReadonlySet<string>): boolean {
  if (msg.role !== "user" || !Array.isArray(msg.content)) return false;
  return msg.content.some((blk) => blk.type === "tool_result" && expectedIds.has(blk.tool_use_id));
}

function stripOrphanToolResultsFromMsg(msg: Msg): Msg | null {
  if (msg.role !== "user" || !Array.isArray(msg.content)) return msg;
  const kept = msg.content.filter((blk) => blk.type !== "tool_result");
  if (kept.length === msg.content.length) return msg;
  if (kept.length === 0) return null;
  return { ...msg, content: kept };
}

/**
 * Folds a raw `Msg[]` stream into indivisible, wire-safe `HistoryUnit[]`:
 * - Pairs `assistant(tool_use)` with immediately following matching `user(tool_result)` messages.
 * - Drops unmatched orphan `tool_use` blocks (preserving any companion text) and strips
 *   unmatched orphan `tool_result` blocks or partial concurrent tool-batch remainders so
 *   every surviving `AtomicToolExchangeUnit` holds a strict 1:1 `tool_use` <-> `tool_result` match.
 */
export function foldHistoryIntoAtomicUnits(messages: readonly Msg[]): HistoryUnit[] {
  const units: HistoryUnit[] = [];
  let i = 0;
  while (i < messages.length) {
    const cur = messages[i]!;
    const toolUseIds = extractToolUseIds(cur);
    if (toolUseIds.length > 0 && Array.isArray(cur.content)) {
      const idSet = new Set(toolUseIds);
      const rawResultMsgs: Msg[] = [];
      let j = i + 1;
      while (j < messages.length && hasMatchingToolResult(messages[j]!, idSet)) {
        rawResultMsgs.push(messages[j]!);
        j += 1;
      }
      const returnedIds = new Set<string>();
      for (const rm of rawResultMsgs) {
        if (!Array.isArray(rm.content)) continue;
        for (const blk of rm.content) {
          if (blk.type === "tool_result" && idSet.has(blk.tool_use_id)) {
            returnedIds.add(blk.tool_use_id);
          }
        }
      }
      if (returnedIds.size === 0) {
        // Orphan tool_use with zero tool_results: drop tool_use blocks, keep any non-empty text.
        const nonToolBlocks = cur.content.filter((b) => b.type !== "tool_use");
        if (nonToolBlocks.length > 0) {
          units.push({ kind: "single", messages: [{ ...cur, content: nonToolBlocks }] });
        }
        i = j;
        continue;
      }
      const matchedAssistantBlocks = cur.content.filter(
        (b) => b.type !== "tool_use" || returnedIds.has(b.id),
      );
      const matchedResultMsgs: Msg[] = [];
      for (const rm of rawResultMsgs) {
        if (!Array.isArray(rm.content)) continue;
        const keptBlocks = rm.content.filter(
          (b) => b.type !== "tool_result" || returnedIds.has(b.tool_use_id),
        );
        if (keptBlocks.length > 0) matchedResultMsgs.push({ ...rm, content: keptBlocks });
      }
      units.push({
        kind: "tool_exchange",
        assistantMsg: { ...cur, content: matchedAssistantBlocks },
        resultMsgs: matchedResultMsgs,
        toolUseIds: toolUseIds.filter((id) => returnedIds.has(id)),
      });
      i = j;
      continue;
    }
    const sanitized = stripOrphanToolResultsFromMsg(cur);
    if (sanitized) units.push({ kind: "single", messages: [sanitized] });
    i += 1;
  }
  return units;
}

function mergeAdjacentSameRole(prev: Msg, next: Msg): Msg {
  if (typeof prev.content === "string" && typeof next.content === "string") {
    return { ...prev, content: prev.content && next.content ? `${prev.content}\n\n${next.content}` : prev.content || next.content };
  }
  const toBlocks = (c: Msg["content"]): ContentBlock[] =>
    typeof c === "string" ? (c ? [{ type: "text", text: c }] : []) : [...c];
  return { ...prev, content: [...toBlocks(prev.content), ...toBlocks(next.content)] };
}

/**
 * Flattens atomic `HistoryUnit[]` back into a wire-safe `Msg[]` sequence, guaranteeing
 * zero back-to-back `assistant -> assistant` (or `user -> user`) role collisions that would
 * otherwise trigger HTTP 400 on Anthropic/OpenAI.
 */
export function flattenHistoryUnits(units: readonly HistoryUnit[]): Msg[] {
  const raw: Msg[] = [];
  for (const u of units) {
    if (u.kind === "single") raw.push(u.messages[0]);
    else raw.push(u.assistantMsg, ...u.resultMsgs);
  }
  const out: Msg[] = [];
  for (const msg of raw) {
    const prev = out[out.length - 1];
    if (prev && prev.role === msg.role) {
      out[out.length - 1] = mergeAdjacentSameRole(prev, msg);
    } else {
      out.push(msg);
    }
  }
  return out;
}

function estimateUnitTokens(unit: HistoryUnit): number {
  const msgs = unit.kind === "single" ? unit.messages : [unit.assistantMsg, ...unit.resultMsgs];
  let total = 0;
  for (const m of msgs) {
    if (typeof m.content === "string") {
      total += estimateTextTokens(m.content) + 4;
    } else {
      for (const blk of m.content) {
        if (blk.type === "text") total += estimateTextTokens(blk.text);
        else if (blk.type === "tool_result") total += estimateTextTokens(blk.content) + 8;
        else if (blk.type === "tool_use") total += estimateTextTokens(JSON.stringify(blk.input ?? {})) + 12;
        else if (blk.type === "image") total += 1_600;
      }
    }
  }
  return total;
}

function summarizeHistoryUnit(unit: HistoryUnit): string {
  if (unit.kind === "tool_exchange") {
    const names = Array.isArray(unit.assistantMsg.content)
      ? unit.assistantMsg.content
          .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
          .map((b) => b.name)
      : [];
    const results = unit.resultMsgs
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result")
      .map((b) => clip(oneLine(scrubHandoffText(b.content)), 120));
    return `- [工具核查 ${names.join(",") || "tool"}] ${results.slice(0, 2).join("；") || "已完成"}`;
  }
  const msg = unit.messages[0];
  const roleLabel = msg.role === "user" ? "用户" : "回复";
  const text =
    typeof msg.content === "string"
      ? msg.content
      : msg.content
          .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join(" ");
  const clean = clip(oneLine(scrubHandoffText(text)), 160);
  return clean ? `- ${roleLabel}：${clean}` : "";
}

export interface CrossTurnCompactionInput {
  messages: readonly Msg[];
  contextWindowTokens: number;
  nowMs?: number;
  lastCacheHitMs?: number;
  cacheTtlMs?: number;
  triggerRatio?: number;
  minRetainedUnits?: number;
  customSummarizer?: (archivedUnits: readonly HistoryUnit[]) => string;
  /** Optional channel/contact partition boundary keeping compaction strictly isolated per partition. */
  partitionKey?: ChannelContextPartitionKey;
}

export interface CrossTurnCompactionResult {
  compacted: boolean;
  reason: "below_threshold" | "circuit_open" | "non_shrinking" | "window_80pct" | "cache_ttl_90pct";
  messages: Msg[];
  tokensBefore: number;
  tokensAfter: number;
  archivedUnits: number;
  retainedUnits: number;
  circuitOpen: boolean;
  consecutiveFailures: number;
  replyLanguageAnchor: string;
}

/**
 * Stateful cross-turn rolling compactor with:
 * - Atomic `HistoryUnit` slicing (never splits `tool_use`/`tool_result` pairs)
 * - 80% window rolling summary trigger + 90% cache-TTL pre-compaction trigger
 * - 3 consecutive non-shrinking failures circuit breaker
 * - 160-character `<pocket_reply_language>` owner-phrasing anchor
 */
export class CrossTurnRollingCompactor {
  private consecutiveNonShrinking = 0;
  private circuitOpen = false;
  private readonly partitionFailures = new Map<string, number>();

  get state(): { circuitOpen: boolean; consecutiveFailures: number } {
    return { circuitOpen: this.circuitOpen, consecutiveFailures: this.consecutiveNonShrinking };
  }

  resetCircuit(partitionKey?: ChannelContextPartitionKey): void {
    if (partitionKey) { this.partitionFailures.delete(buildChannelContextPartitionId(partitionKey)); return; }
    this.consecutiveNonShrinking = 0;
    this.circuitOpen = false;
    this.partitionFailures.clear();
  }

  compact(input: CrossTurnCompactionInput): CrossTurnCompactionResult {
    const partId = input.partitionKey ? buildChannelContextPartitionId(input.partitionKey) : null;
    const scopedMessages = input.partitionKey ? filterMessagesForChannelPartition(input.messages, input.partitionKey) : input.messages;
    const units = foldHistoryIntoAtomicUnits(scopedMessages);
    const tokensBefore = units.reduce((sum, u) => sum + estimateUnitTokens(u), 0);
    const rawWindow = Number.isFinite(input.contextWindowTokens) ? input.contextWindowTokens : 0;
    const windowTokens = Math.max(1_024, Math.floor(rawWindow));
    const triggerRatio =
      typeof input.triggerRatio === "number" && Number.isFinite(input.triggerRatio) && input.triggerRatio > 0 && input.triggerRatio <= 1
        ? input.triggerRatio
        : CROSS_TURN_COMPACTION_TRIGGER_RATIO;
    const minRetained =
      typeof input.minRetainedUnits === "number" && Number.isFinite(input.minRetainedUnits)
        ? Math.max(1, Math.floor(input.minRetainedUnits))
        : COMPACTION_MIN_RETAINED_UNITS;
    const windowRatio = tokensBefore / windowTokens;

    const cacheTtlMs =
      typeof input.cacheTtlMs === "number" && Number.isFinite(input.cacheTtlMs) && input.cacheTtlMs >= 0
        ? input.cacheTtlMs
        : DEFAULT_PROMPT_CACHE_TTL_MS;
    const elapsedSinceCache =
      typeof input.nowMs === "number" && Number.isFinite(input.nowMs) &&
      typeof input.lastCacheHitMs === "number" && Number.isFinite(input.lastCacheHitMs)
        ? Math.max(0, input.nowMs - input.lastCacheHitMs) : 0;
    const ttlPrecompactDue =
      cacheTtlMs > 0 &&
      elapsedSinceCache >= cacheTtlMs * CACHE_TTL_PRECOMPACT_RATIO &&
      windowRatio >= CACHE_TTL_PRECOMPACT_MIN_WINDOW_RATIO;
    const failures = partId ? (this.partitionFailures.get(partId) ?? 0) : this.consecutiveNonShrinking;
    const isCircuitOpen = partId ? failures >= COMPACTION_MAX_CONSECUTIVE_FAILURES : this.circuitOpen;

    if (isCircuitOpen) {
      return {
        compacted: false, reason: "circuit_open", messages: [...scopedMessages],
        tokensBefore, tokensAfter: tokensBefore, archivedUnits: 0, retainedUnits: units.length,
        circuitOpen: true, consecutiveFailures: failures, replyLanguageAnchor: "",
      };
    }

    const triggerReason: "window_80pct" | "cache_ttl_90pct" | null =
      windowRatio >= triggerRatio ? "window_80pct" : ttlPrecompactDue ? "cache_ttl_90pct" : null;

    if (!triggerReason || units.length <= minRetained) {
      return {
        compacted: false, reason: "below_threshold", messages: [...scopedMessages],
        tokensBefore, tokensAfter: tokensBefore, archivedUnits: 0, retainedUnits: units.length,
        circuitOpen: false, consecutiveFailures: failures, replyLanguageAnchor: "",
      };
    }

    const cutUnitIdx = Math.max(1, units.length - minRetained);
    const archivedUnits = units.slice(0, cutUnitIdx);
    const retainedUnits = units.slice(cutUnitIdx);

    const recentOwnerQuotes: string[] = [];
    for (const u of [...archivedUnits, ...retainedUnits]) {
      if (u.kind !== "single") continue;
      const m = u.messages[0];
      if (m.role !== "user") continue;
      const txt =
        typeof m.content === "string"
          ? m.content
          : m.content
              .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
              .map((b) => b.text)
              .join(" ");
      if (txt.trim() && !txt.trim().startsWith(HANDOFF_MESSAGE_PREFIX)) {
        recentOwnerQuotes.push(txt.trim());
      }
    }
    const languageAnchor = buildReplyLanguageAnchor(recentOwnerQuotes);

    const summaryBody = input.customSummarizer
      ? input.customSummarizer(archivedUnits)
      : clip(archivedUnits.map(summarizeHistoryUnit).filter(Boolean).join("\n"), ROLLING_SUMMARY_MAX_CHARS);

    const usagePct = Math.min(100, Math.round(windowRatio * 100));
    const headerLine = input.partitionKey
      ? `${formatHandoffHeaderLine(usagePct, false)} ${formatPartitionSummaryTag(input.partitionKey)}`
      : formatHandoffHeaderLine(usagePct, false);
    const summaryContent = [headerLine, summaryBody || "- 已归档较早对话上下文。", languageAnchor].filter(Boolean).join("\n");

    const firstRetainedRole =
      retainedUnits[0]?.kind === "tool_exchange" ? "assistant" : retainedUnits[0]?.messages[0].role;
    const nextUnits: HistoryUnit[] =
      firstRetainedRole === "assistant"
        ? [{ kind: "single", messages: [{ role: "user", content: summaryContent }] }, ...retainedUnits]
        : [
            { kind: "single", messages: [{ role: "user", content: summaryContent }] },
            { kind: "single", messages: [{ role: "assistant", content: HANDOFF_ACK_ASSISTANT_TEXT }] },
            ...retainedUnits,
          ];
    const nextMessages = flattenHistoryUnits(nextUnits);
    const tokensAfter = nextUnits.reduce((sum, u) => sum + estimateUnitTokens(u), 0);

    if (tokensAfter >= tokensBefore) {
      const nextFailures = failures + 1;
      const nextOpen = nextFailures >= COMPACTION_MAX_CONSECUTIVE_FAILURES;
      if (partId) this.partitionFailures.set(partId, nextFailures);
      else { this.consecutiveNonShrinking = nextFailures; this.circuitOpen = nextOpen; }
      return {
        compacted: false, reason: "non_shrinking", messages: [...scopedMessages],
        tokensBefore, tokensAfter, archivedUnits: 0, retainedUnits: units.length,
        circuitOpen: nextOpen, consecutiveFailures: nextFailures, replyLanguageAnchor: languageAnchor,
      };
    }

    if (partId) this.partitionFailures.set(partId, 0);
    else this.consecutiveNonShrinking = 0;
    return {
      compacted: true, reason: triggerReason, messages: nextMessages,
      tokensBefore, tokensAfter, archivedUnits: archivedUnits.length, retainedUnits: retainedUnits.length,
      circuitOpen: false, consecutiveFailures: 0, replyLanguageAnchor: languageAnchor,
    };
  }
}
