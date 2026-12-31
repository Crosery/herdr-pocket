/**
 * Pure, React-Native-free mobile chat folding, event merging, chronological command interleaving,
 * unread anchor tracking, and shell reconciliation helpers.
 *
 * Kept pure so both `apps/mobile/src/components/chat.tsx` and hermetic Node tests/benchmarks
 * execute the exact same production algorithms.
 */
import {
  appendPeer,
  type PeerRow,
  compareConvEvents,
  formatModelSwitchSummary,
  isAskQuestionResultOutput,
  isCommandErrorOutput,
  isDismissedCommandOutput,
  isQuestionToolName,
  parseAskQuestionInput,
  parseHcPeerEnvelope,
  parseLocalCommandOutputTag,
  parseModelSwitchEvent,
  parsePeerProtocolEnvelope,
  parseSlashCommandTag,
  parseStructuredUserBlock,
  resolveHcSenderAgentKey,
  sameMessage,
  sanitizeAntigravityUserMessageText,
  splitFiles,
  summarizeAskQuestionInput,
  textWithFiles,
  unwrapPastedContent,
  type ChatDisplayMode,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import type { CapturedMobileCommand, Followed } from "./outbox";
import { interleaveMobilePendingSends } from "./mobileChatDedup";
import {
  FINAL_ASSISTANT_DUP_WINDOW_MS,
  KEEP_EVENTS,
  canCoalesceFinalDuplicateAssistant,
  compareConvEventsSafe,
  getTrimmedLiveDroppedWatermark,
  mergeEvents,
  normalizeAssistantDedupText,
  resolveUserVisibleToolPromotions,
  type PromotedToolMessageMeta,
} from "./mobileChatFoldProjection";
export { KEEP_EVENTS, mergeEvents };
import type { MobileSessionResetNotice } from "./sessionReset";
import type { PendingSend } from "./store";
import { shellTurnMatchesCommand, type ShellChatTurn } from "./terminalChat";

export type ToolCall = Extract<ConvEvent, { kind: "tool_call" }>;
export type ToolResult = Extract<ConvEvent, { kind: "tool_result" }>;

export type MobileTurnEntry =
  | { kind: "tool"; item: Extract<Row, { type: "tool" }> }
  | { kind: "thinking"; id: string; text: string; streaming?: boolean; freshLive?: boolean; streamKey?: string }
  | { kind: "note"; id: string; summary: string; text: string };

export type Row =
  | (PeerRow & { type: "peer" })
  | { type: "user"; id: string; eventId?: string; text: string; ts: number; pos?: string; injected?: string; pictures?: string[]; attachments?: readonly string[] }
  | { type: "assistant"; id: string; text: string; ts: number; pos?: string; model?: string; partial?: boolean; streaming?: boolean; liveTail?: boolean; freshLive?: boolean; streamKey?: string; projectedTool?: PromotedToolMessageMeta }
  | { type: "thinking"; id: string; text: string; ts?: number; pos?: string; defaultOpen?: boolean; streaming?: boolean; freshLive?: boolean; streamKey?: string }
  | { type: "tool"; id: string; call: ToolCall; result?: ToolResult; orphaned?: boolean }
  /** A run of tool calls folded into one cohesive progressive block in standard/compact mode. */
  | {
      type: "tools";
      id: string;
      items: Extract<Row, { type: "tool" }>[];
      thoughts?: string[];
      notes?: Array<{ summary: string; text: string }>;
      entries?: MobileTurnEntry[];
      latestThought?: string;
      streamingThinking?: boolean;
      defaultOpen?: boolean;
      hasFollowingAssistant?: boolean;
      categorySummary?: string;
      ts?: number;
      pos?: string;
      endPos?: string;
    }
  /** Sent from this phone, not yet echoed by the session. */
  | { type: "pending"; id: string; text: string; ts: number; pictures?: string[]; send: PendingSend; agentKey: string }
  | { type: "terminal_queued"; id: string; text: string }
  | { type: "turn_end"; id: string; ts: number; pos?: string }
  | { type: "model_switch"; id: string; ts: number; pos?: string; label: string; model?: string; thinking?: string }
  | {
      type: "command_result";
      id: string;
      command: string;
      text: string;
      isError: boolean;
      panelState?: "none" | "closed" | "interactive_open";
      ts: number;
      pos?: string;
      captureId?: string;
    }
  | { type: "compact_notice"; id: string; summary: string; ts: number; pos?: string }
  | { type: "session_cleared"; id: string; label: string; ts: number; pos?: string }
  | { type: "system"; id: string; text: string; summary: string; ts?: number; pos?: string };

/** Module-scope hoisted constants (M1: zero per-fold allocations). */
export const MOBILE_NOISY_SUBTYPES = new Set(["reminder", "自动插入", "system_message", "developer"]);
export const MOBILE_NOISY_PREFIX_RE =
  /^\s*(?:<(?:SYSTEM_MESSAGE|ephemeral_message|session_context|INSTRUCTIONS|system-reminder|environment_context)\b|Base directory for this skill:\s+\S|\[Image:\s*original\b[^\]]*\]\s*$)/i;

export function isMobileHiddenNoise(text: string, subtype?: string): boolean {
  const sub = subtype?.trim().toLowerCase();
  if (sub && MOBILE_NOISY_SUBTYPES.has(sub)) return true;
  if (subtype === "自动插入") return true;
  return MOBILE_NOISY_PREFIX_RE.test(text);
}

/** Fallback one-liner for a system note without a hostd `summary`. */
export function systemSummary(text: string): string {
  const first = text
    .replace(/<[^>]+>/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "系统提醒";
  return first.length > 24 ? `${first.slice(0, 23)}…` : first;
}

const MODEL_SWITCH_COALESCE_MS = FINAL_ASSISTANT_DUP_WINDOW_MS;
const USER_ECHO_WHITESPACE_RE = /[\s\u200B\u200C\uFEFF]+/g;

const IMAGE_PLACEHOLDER_LINE_RE = /^\[Image #\d+\]$/i;
const IMAGE_PATH_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
function isAttachmentLineCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  const aPh = IMAGE_PLACEHOLDER_LINE_RE.test(a.trim());
  const bPh = IMAGE_PLACEHOLDER_LINE_RE.test(b.trim());
  if (aPh && bPh) return false;
  if (aPh) return IMAGE_PATH_EXT_RE.test(b.trim());
  if (bPh) return IMAGE_PATH_EXT_RE.test(a.trim());
  return false;
}
function isPlaceholderRichAttachments(lines: readonly string[]): boolean {
  return lines.some((l) => IMAGE_PLACEHOLDER_LINE_RE.test(l.trim()));
}

/**
 * Appends a `model_switch` pill, coalescing within 15s ONLY when complementing
 * model + thinking or deduplicating an identical model — never overwriting a
 * distinct model with a different one!
 */
export function pushModelSwitch(
  rows: Row[],
  id: string,
  ts: number,
  sw: { model?: string; thinking?: string; rawLabel?: string },
): void {
  const prev = rows[rows.length - 1];
  if (prev?.type === "model_switch" && Math.abs(ts - prev.ts) <= MODEL_SWITCH_COALESCE_MS) {
    const prevModel = prev.model?.trim().toLowerCase();
    const nextModel = sw.model?.trim().toLowerCase();
    const prevThinking = prev.thinking?.trim().toLowerCase();
    const nextThinking = sw.thinking?.trim().toLowerCase();
    const distinctModel = Boolean(prevModel && nextModel && prevModel !== nextModel);
    const distinctThinking = Boolean(prevThinking && nextThinking && prevThinking !== nextThinking);
    if (!distinctModel && !distinctThinking) {
      const model = sw.model ?? prev.model;
      const thinking = sw.thinking ?? prev.thinking;
      const label =
        model || thinking
          ? formatModelSwitchSummary({ model, thinking })
          : sw.rawLabel ?? prev.label;
      rows[rows.length - 1] = { ...prev, model, thinking, label, ts };
      return;
    }
  }
  const label =
    sw.model || sw.thinking
      ? formatModelSwitchSummary({ model: sw.model, thinking: sw.thinking })
      : sw.rawLabel ?? "切换模型";
  rows.push({ type: "model_switch", id, ts, label, model: sw.model, thinking: sw.thinking });
}

export interface FoldEventsStats {
  rows: Row[];
  fallbackScans: number;
  fallbackSteps: number;
}

export interface FoldEventsOptions {
  isAskResult?: typeof isAskQuestionResultOutput;
}

export interface MobileInlineThinkingSplit {
  thoughts: string[];
  answer: string;
}

export { inferFallbackContextLimit as inferMobileFallbackContextLimit } from "@herdr-pocket/protocol";

interface MobileParsedThinkTag {
  isClose: boolean;
  name: "think" | "thinking";
  end: number;
}

function matchMobileThinkTag(lower: string, text: string, i: number): MobileParsedThinkTag | null {
  const len = text.length;
  let isClose = false;
  let name: "think" | "thinking" | "" = "";
  let afterName = -1;
  if (lower.startsWith("</thinking", i)) {
    isClose = true;
    name = "thinking";
    afterName = i + 10;
  } else if (lower.startsWith("</think", i)) {
    isClose = true;
    name = "think";
    afterName = i + 7;
  } else if (lower.startsWith("<thinking", i)) {
    name = "thinking";
    afterName = i + 9;
  } else if (lower.startsWith("<think", i)) {
    name = "think";
    afterName = i + 6;
  }
  if (!name) return null;
  let gt = afterName;
  while (gt < len && (text[gt] === " " || text[gt] === "\t")) gt += 1;
  if (gt >= len || text[gt] !== ">") return null;
  return { isClose, name, end: gt + 1 };
}

function hasMobileClosingFenceAhead(text: string, from: number, fenceChar: string, fenceLen: number): boolean {
  const len = text.length;
  let pos = from;
  while (pos < len) {
    let j = pos;
    while (j < len && j - pos < 3 && text[j] === " ") j += 1;
    let run = 0;
    while (j + run < len && text[j + run] === fenceChar) run += 1;
    if (run >= fenceLen) {
      let tail = j + run;
      while (tail < len && (text[tail] === " " || text[tail] === "\t")) tail += 1;
      if (tail >= len || text[tail] === "\n" || text[tail] === "\r") {
        return true;
      }
    }
    const nl = text.indexOf("\n", pos);
    if (nl < 0) break;
    pos = nl + 1;
  }
  return false;
}

/**
 * Extracts inline `<think>...</think>` / `<thinking>...</thinking>` reasoning blocks (including
 * DeepSeek R1 prompt-prefilled orphan leading `</think>`, nested `<think>` tags, and streaming
 * unclosed `<think>`) in strictly O(n) time while ignoring Markdown fenced code blocks and inline
 * code spans both outside and inside reasoning blocks.
 */
interface MobileInlineThinkingSplitInternal extends MobileInlineThinkingSplit {
  unclosedThinking: boolean;
}

function splitMobileInlineThinkingInternal(
  text: string,
  opts?: { partial?: boolean },
): MobileInlineThinkingSplitInternal {
  if (!text || !text.includes("<")) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }
  const lower = text.toLowerCase();
  if (!lower.includes("<think") && !lower.includes("</think")) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }

  const len = text.length;
  const thoughts: string[] = [];
  const answerParts: string[] = [];
  let answerSegStart = 0;
  let hasVisibleAnswerBefore = false;
  let sawAnyOpenThink = false;

  let activeTag: "" | "think" | "thinking" = "";
  let activeDepth = 0;
  let thinkTagPos = -1;
  let thinkStart = -1;

  let i = 0;
  let atLineStart = true;
  let fenceChar = "";
  let fenceLen = 0;
  let inlineTickLen = 0;
  let minUnclosedBacktickFence = Infinity;
  let minUnclosedTildeFence = Infinity;

  const markVisible = (from: number, to: number) => {
    if (hasVisibleAnswerBefore || to <= from) return;
    for (let k = from; k < to; k += 1) {
      const c = text.charCodeAt(k);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
        hasVisibleAnswerBefore = true;
        return;
      }
    }
  };

  while (i < len) {
    const ch = text[i]!;

    if (fenceLen > 0) {
      if (atLineStart) {
        let j = i;
        while (j < len && j - i < 3 && text[j] === " ") j += 1;
        let run = 0;
        while (j + run < len && text[j + run] === fenceChar) run += 1;
        if (run >= fenceLen) {
          let tail = j + run;
          while (tail < len && (text[tail] === " " || text[tail] === "\t")) tail += 1;
          if (tail >= len || text[tail] === "\n" || text[tail] === "\r") {
            fenceChar = "";
            fenceLen = 0;
            i = tail < len ? (text[tail] === "\r" && text[tail + 1] === "\n" ? tail + 2 : tail + 1) : len;
            atLineStart = true;
            continue;
          }
        }
      }
      const nl = text.indexOf("\n", i);
      if (nl < 0) {
        i = len;
      } else {
        i = nl + 1;
        atLineStart = true;
      }
      continue;
    }

    if (inlineTickLen > 0) {
      if (ch === "`") {
        let run = 1;
        while (i + run < len && text[i + run] === "`") run += 1;
        if (run === inlineTickLen) {
          inlineTickLen = 0;
        }
        i += run;
        atLineStart = false;
        continue;
      }
      atLineStart = ch === "\n";
      i += 1;
      continue;
    }

    if (atLineStart) {
      let j = i;
      while (j < len && j - i < 3 && text[j] === " ") j += 1;
      const fc = text[j];
      if (fc === "`" || fc === "~") {
        let run = 0;
        while (j + run < len && text[j + run] === fc) run += 1;
        if (run >= 3) {
          const nl = text.indexOf("\n", j + run);
          const infoEnd = nl < 0 ? len : nl;
          const backtickInInfo = fc === "`" ? text.indexOf("`", j + run) : -1;
          const validFence = fc === "~" || backtickInInfo === -1 || backtickInInfo >= infoEnd;
          if (validFence) {
            const afterNl = nl < 0 ? len : nl + 1;
            let enterFence = true;
            if (activeDepth > 0) {
              const minUnclosed = fc === "`" ? minUnclosedBacktickFence : minUnclosedTildeFence;
              if (run >= minUnclosed) {
                enterFence = false;
              } else if (!hasMobileClosingFenceAhead(text, afterNl, fc, run)) {
                enterFence = false;
                if (fc === "`") minUnclosedBacktickFence = Math.min(minUnclosedBacktickFence, run);
                else minUnclosedTildeFence = Math.min(minUnclosedTildeFence, run);
              }
            }
            if (enterFence) {
              fenceChar = fc;
              fenceLen = run;
              i = afterNl;
              atLineStart = true;
              continue;
            }
          }
        }
      }
    }

    if (ch === "`") {
      let run = 1;
      while (i + run < len && text[i + run] === "`") run += 1;
      const paraBreak = text.indexOf("\n\n", i + run);
      const searchLimit = Math.min(len, paraBreak >= 0 ? paraBreak : len, i + run + 4096);
      let search = i + run;
      let matched = false;
      while (search < searchLimit) {
        const nextTick = text.indexOf("`", search);
        if (nextTick < 0 || nextTick >= searchLimit) break;
        let closeRun = 1;
        while (nextTick + closeRun < len && text[nextTick + closeRun] === "`") closeRun += 1;
        if (closeRun === run) {
          matched = true;
          break;
        }
        search = nextTick + closeRun;
      }
      if (matched) {
        inlineTickLen = run;
      }
      i += run;
      atLineStart = false;
      continue;
    }

    if (ch === "<") {
      const tag = matchMobileThinkTag(lower, text, i);
      if (tag) {
        if (activeDepth > 0) {
          if (!tag.isClose && tag.name === activeTag) {
            activeDepth += 1;
            i = tag.end;
            atLineStart = false;
            continue;
          }
          if (tag.isClose && tag.name === activeTag) {
            activeDepth -= 1;
            if (activeDepth === 0) {
              if (thinkTagPos > answerSegStart) {
                answerParts.push(text.slice(answerSegStart, thinkTagPos));
              }
              const inner = text.slice(thinkStart, i).trim();
              if (inner) thoughts.push(inner);
              activeTag = "";
              thinkTagPos = -1;
              thinkStart = -1;
              answerSegStart = tag.end;
            }
            i = tag.end;
            atLineStart = false;
            continue;
          }
        } else if (!tag.isClose) {
          sawAnyOpenThink = true;
          markVisible(answerSegStart, i);
          activeTag = tag.name;
          activeDepth = 1;
          thinkTagPos = i;
          thinkStart = tag.end;
          i = tag.end;
          atLineStart = false;
          continue;
        } else if (!sawAnyOpenThink && thoughts.length === 0 && answerParts.length === 0) {
          const inner = text.slice(answerSegStart, i).trim();
          if (inner) thoughts.push(inner);
          answerSegStart = tag.end;
          hasVisibleAnswerBefore = false;
          i = tag.end;
          atLineStart = false;
          continue;
        }
      }
    }

    if (ch === "\n") {
      atLineStart = true;
    } else if (ch !== "\r") {
      atLineStart = false;
    }
    i += 1;
  }

  let unclosedThinking = false;
  if (activeDepth > 0) {
    if (!hasVisibleAnswerBefore || opts?.partial) {
      if (thinkTagPos > answerSegStart) {
        answerParts.push(text.slice(answerSegStart, thinkTagPos));
      }
      const inner = text.slice(thinkStart).trim();
      if (inner) {
        thoughts.push(inner);
        unclosedThinking = true;
      }
      answerSegStart = len;
    }
  }

  if (thoughts.length === 0 && answerParts.length === 0 && answerSegStart === 0) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }
  if (answerSegStart < len) {
    answerParts.push(text.slice(answerSegStart));
  }
  const answer = answerParts.join("").replace(/^\s+/, "").trimEnd();
  return { thoughts, answer, unclosedThinking };
}

export function splitMobileInlineThinking(
  text: string,
  opts?: { partial?: boolean },
): MobileInlineThinkingSplit {
  const { thoughts, answer } = splitMobileInlineThinkingInternal(text, opts);
  return { thoughts, answer };
}

export interface MobileIncrementalFoldCache {
  mode: ChatDisplayMode;
  isAskResult: typeof isAskQuestionResultOutput;
  lastEvents: readonly ConvEvent[];
  lastEventCount: number;
  lastRows: Row[];
  prefixEventCount: number;
  prefixEvents: ConvEvent[];
  prefixRows: Row[];
  prefixCallIds: Set<string>;
  prefixResultIds: Set<string>;
  prefixPromotedScopeCalls: Set<string>;
  barrierAssistantTs: number;
  barrierAssistantId: string;
  barrierAssistantPos?: string;
  barrierAssistantFromProjectedTool?: boolean;
  barrierAssistantNormText: string;
}

export interface MobileIncrementalFoldResult {
  rows: Row[];
  cache: MobileIncrementalFoldCache;
  reusedPrefixRows: number;
}

interface InternalFoldEventsResult extends FoldEventsStats {
  lastBarrierEventIdx: number;
  lastBarrierGroupedRowCount: number;
  barrierCallIds: Set<string>;
  barrierResultIds: Set<string>;
  barrierPromotedScopeCalls: Set<string>;
  barrierAssistantTs: number;
  barrierAssistantId: string;
  barrierAssistantPos?: string;
  barrierAssistantFromProjectedTool?: boolean;
  barrierAssistantNormText: string;
}

function foldEventsInternal(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
  hasPriorNonTurnEndRow = false,
  collectBarrierIds = false,
  eventIndexOffset = 0,
): InternalFoldEventsResult {
  const matchAskResult = opts?.isAskResult ?? isAskQuestionResultOutput;
  const promotionPlan = resolveUserVisibleToolPromotions(events);
  const hasPromotions = promotionPlan.promotedByCallIndex.size > 0;
  const hasSuppressedResults = promotionPlan.suppressedResultIndices.size > 0;
  const rows: Row[] = [];
  const openToolIdxByCallId = new Map<string, number | number[]>();
  const lastCompletedToolIdxByCallId = new Map<string, number>();
  const openToolIndices: number[] = [];
  let openQuestionCount = 0;
  let fallbackScans = 0;
  let fallbackSteps = 0;
  const defaultOpen = mode === "expanded";
  let pendingCommandLabel: { name: string; ts: number } | null = null;
  let activeStreamingRowIdx = -1;
  let sawResultSinceLastCall = false;
  let lastBarrierEventIdx = -1;
  let lastBarrierRawRowCount = 0;
  let lastBarrierAssistantTs = 0;
  let lastBarrierAssistantId = "";
  let lastBarrierAssistantPos: string | undefined;
  let lastBarrierAssistantFromProjectedTool = false;
  let lastBarrierAssistantNormText = "";
  let maxPromotedResultIdx = -1;
  const seenCallIdsList: string[] = [];
  let lastBarrierCallIdCount = 0;
  const seenResultIdsList: string[] = [];
  let lastBarrierResultIdCount = 0;
  const seenPromotedScopeCallsList: string[] = [];
  let lastBarrierPromotedScopeCallCount = 0;

  const clearPriorStreaming = () => {
    if (activeStreamingRowIdx < 0) return;
    const prev = rows[activeStreamingRowIdx];
    if (prev && prev.type === "thinking" && prev.streaming) {
      delete prev.streaming;
    } else if (prev && prev.type === "assistant" && (prev.streaming || prev.partial)) {
      delete prev.streaming;
      if (prev.partial) prev.partial = false;
    }
    activeStreamingRowIdx = -1;
  };

  const pushOpenToolIdx = (callId: string, idx: number) => {
    const cur = openToolIdxByCallId.get(callId);
    if (cur === undefined) openToolIdxByCallId.set(callId, idx);
    else if (typeof cur === "number") openToolIdxByCallId.set(callId, [cur, idx]);
    else cur.push(idx);
  };

  const shiftOpenToolIdx = (callId: string): number | undefined => {
    const cur = openToolIdxByCallId.get(callId);
    if (cur === undefined) return undefined;
    if (typeof cur === "number") { openToolIdxByCallId.delete(callId); return cur; }
    const idx = cur.length === 1 ? cur.pop()! : cur.shift()!;
    if (cur.length === 0) openToolIdxByCallId.delete(callId);
    return idx;
  };

  const removeOpenToolIdx = (callId: string, rowIdx: number) => {
    const cur = openToolIdxByCallId.get(callId);
    if (cur === undefined) return;
    if (typeof cur === "number") { if (cur === rowIdx) openToolIdxByCallId.delete(callId); return; }
    const pos = cur.indexOf(rowIdx);
    if (pos >= 0) {
      cur.splice(pos, 1);
      if (cur.length === 0) openToolIdxByCallId.delete(callId);
    }
  };

  const finalizeOpenTools = () => {
    if (openToolIndices.length > 0) {
      if (openToolIdxByCallId.size > 0) {
        for (let k = 0; k < openToolIndices.length; k += 1) {
          const r = rows[openToolIndices[k]!];
          if (r?.type === "tool" && !r.result && !r.orphaned) {
            r.orphaned = true;
            if (isQuestionToolName(r.call.name)) openQuestionCount = Math.max(0, openQuestionCount - 1);
          }
        }
        openToolIdxByCallId.clear();
      }
      openToolIndices.length = 0;
    }
    sawResultSinceLastCall = false;
  };

  const lookaheadOutcome = (idx: number): "error" | "dismissed" | "output" | "model_switch" | null => {
    const cur = events[idx]!;
    for (let j = idx + 1; j < events.length; j += 1) {
      const next = events[j]!;
      if (Math.abs(next.ts - cur.ts) > 15_000) break;
      if (
        next.kind === "assistant_message" ||
        next.kind === "tool_call" ||
        (next.kind === "user_message" && !next.synthetic)
      ) {
        break;
      }
      if (next.kind !== "system") continue;
      const parsedOut = parseLocalCommandOutputTag(next.text);
      const body = (parsedOut?.body ?? next.text).trim();
      if (!body) continue;
      if (isDismissedCommandOutput(body)) return "dismissed";
      if (next.subtype === "command_error" || parsedOut?.isError || isCommandErrorOutput(body)) return "error";
      const nextSw = parseModelSwitchEvent(next);
      if (nextSw && (nextSw.model || nextSw.thinking || nextSw.ackOnly)) return "model_switch";
      if (next.subtype === "command_output" || parsedOut) return "output";
    }
    return null;
  };

  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]!;
    if (e.kind === "system" && e.subtype === "peer" && e.peer) {
      pendingCommandLabel = null;
      const last = rows.at(-1);
      const row = appendPeer(last?.type === "peer" ? last : undefined, e, e.peer);
      if (row) rows.push({ type: "peer", ...row });
      continue;
    }
    if (e.kind === "system") {
      const parsedOut = parseLocalCommandOutputTag(e.text);
      const cleanBody = (parsedOut?.body ?? e.text).trim();
      if (!cleanBody || isDismissedCommandOutput(cleanBody)) continue;
      if (mode !== "expanded" && isMobileHiddenNoise(cleanBody, e.subtype)) continue;
      const cmdTag = parseSlashCommandTag(e.text);
      if (e.subtype === "command" || cmdTag) {
        const nextOut = lookaheadOutcome(i);
        if (nextOut === "error" || nextOut === "output") {
          const cmdName = cmdTag?.full || e.summary?.replace(/^命令\s+/, "").trim() || "";
          if (cmdName) pendingCommandLabel = { name: cmdName, ts: e.ts };
          continue;
        }
        if (nextOut === "dismissed") continue;
        if (nextOut === "model_switch" && !parseModelSwitchEvent(e)) continue;
      }
    }

    switch (e.kind) {
      case "user_message": {
        const hcPeer = !e.synthetic ? parseHcPeerEnvelope(e.text) : null;
        if (hcPeer) {
          clearPriorStreaming();
          finalizeOpenTools();
          pendingCommandLabel = null;
          const last = rows.at(-1);
          const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
            kind: "system",
            id: e.id,
            ts: e.ts,
            pos: e.pos,
            session: e.session,
            subtype: "peer",
            summary: hcPeer.from,
            text: hcPeer.text,
            peer: {
              id: `hc:${e.id}`,
              sender: { agent: resolveHcSenderAgentKey(hcPeer.from) },
              alias: hcPeer.from,
            },
          };
          const row = appendPeer(last?.type === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
          if (row) rows.push({ type: "peer", ...row });
          break;
        }
        const protoPeer = !e.synthetic ? parsePeerProtocolEnvelope(e.text) : null;
        if (protoPeer) {
          clearPriorStreaming();
          finalizeOpenTools();
          pendingCommandLabel = null;
          const last = rows.at(-1);
          const isReply = protoPeer.kind === "peer_reply";
          const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
            kind: "system",
            id: e.id,
            ts: e.ts,
            pos: e.pos,
            session: e.session,
            subtype: "peer",
            summary: protoPeer.from,
            text: protoPeer.text,
            peer: {
              id: `${protoPeer.kind}:${protoPeer.id}:${e.id}`,
              sender: { agent: protoPeer.from },
              alias: protoPeer.from.split(":").at(-1) || protoPeer.from,
              ...(isReply ? { isReply: true, channelLabel: "HRP 协作回复" } : {}),
            },
          };
          const row = appendPeer(last?.type === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
          if (row) rows.push({ type: "peer", ...row });
          break;
        }
        const structuredBlock = !e.synthetic ? parseStructuredUserBlock(e.text) : null;
        if (structuredBlock) {
          clearPriorStreaming();
          finalizeOpenTools();
          pendingCommandLabel = null;
          if (structuredBlock.kind === "peer") {
            const last = rows.at(-1);
            const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
              kind: "system",
              id: e.id,
              ts: e.ts,
              pos: e.pos,
              session: e.session,
              subtype: "peer",
              summary: structuredBlock.alias,
              text: structuredBlock.text,
              peer: {
                id: structuredBlock.id,
                sender: { agent: structuredBlock.from },
                alias: structuredBlock.alias,
                channelLabel: structuredBlock.channelLabel,
              },
            };
            const row = appendPeer(last?.type === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
            if (row) rows.push({ type: "peer", ...row });
          } else {
            rows.push({
              type: "system",
              id: e.id,
              summary: structuredBlock.summary,
              text: structuredBlock.text,
              ts: e.ts,
              pos: e.pos,
            });
          }
          break;
        }
        const sw = parseModelSwitchEvent(e);
        if (sw) {
          const nextOut = lookaheadOutcome(i);
          if (nextOut === "error" || nextOut === "dismissed") break;
          if (!sw.ackOnly || sw.model || sw.thinking) pushModelSwitch(rows, e.id, e.ts, sw);
        } else if (e.synthetic) {
          if (e.text.trim() && (mode === "expanded" || !isMobileHiddenNoise(e.text, "自动插入"))) {
            rows.push({ type: "system", id: e.id, text: e.text, summary: systemSummary(e.text), ts: e.ts });
          }
        } else if (e.text.trim() || e.injected?.trim()) {
          clearPriorStreaming();
          finalizeOpenTools();
          pendingCommandLabel = null;
          const sanitizedUserText = sanitizeAntigravityUserMessageText(e.text).text;
          // Scan past non-substantive rows (`system`/`model_switch`/`compact_notice`) so dual-ID
          // duplicate `user_message` echoes separated by a stray system note still coalesce within 15s,
          // while stopping immediately at any assistant/tool/thinking/turn_end boundary.
          let prevUserRow: Extract<Row, { type: "user" }> | undefined;
          for (let j = rows.length - 1; j >= 0; j -= 1) {
            const cand = rows[j]!;
            if (cand.type === "user") {
              prevUserRow = cand;
              break;
            }
            if (cand.type !== "system" && cand.type !== "model_switch" && cand.type !== "compact_notice") {
              break;
            }
          }
          if (prevUserRow && (Math.abs((e.ts || 0) - (prevUserRow.ts || 0)) <= 15_000 || (Boolean(e.pos) && prevUserRow.pos === e.pos))) {
            const prevSplit = splitFiles(unwrapPastedContent(prevUserRow.text).text);
            const nextSplit = splitFiles(unwrapPastedContent(sanitizedUserText).text);
            const prevCore = (prevSplit.text || (prevSplit.count ? "" : unwrapPastedContent(prevUserRow.text).text.trim())).replace(USER_ECHO_WHITESPACE_RE, "");
            const nextCore = (nextSplit.text || (nextSplit.count ? "" : unwrapPastedContent(sanitizedUserText).text.trim())).replace(USER_ECHO_WHITESPACE_RE, "");
            const sameAtts = prevSplit.count === nextSplit.count && (
              prevSplit.lines.length === 0 || nextSplit.lines.length === 0 ||
              (prevSplit.lines.length === nextSplit.lines.length && prevSplit.lines.every((l, idx) => isAttachmentLineCompatible(l, nextSplit.lines[idx]!)))
            );
            if (prevCore === nextCore && sameAtts) {
              if (nextSplit.lines.length > prevSplit.lines.length || (isPlaceholderRichAttachments(prevSplit.lines) && !isPlaceholderRichAttachments(nextSplit.lines))) {
                prevUserRow.text = sanitizedUserText;
              }
              if (e.pos && !prevUserRow.pos) prevUserRow.pos = e.pos;
              break;
            }
          }
          rows.push({
            type: "user",
            id: e.id,
            text: sanitizedUserText,
            ts: e.ts,
            ...(e.pos ? { pos: e.pos } : {}),
            injected: e.injected?.trim() || undefined,
            ...(e.attachments?.length ? { attachments: e.attachments } : {}),
          });
        }
        break;
      }
      case "assistant_message": {
        if (!e.text.trim()) break;
        const splitRes = splitMobileInlineThinkingInternal(e.text, { partial: e.partial });
        const thoughts = splitRes.thoughts;
        const answer = stripMobileInternalAssistantMetaTags(splitRes.answer);
        const unclosedThinking = splitRes.unclosedThinking;
        if (thoughts.length === 0 && !answer.trim()) break;
        const wasPrevStreamingAsst =
          thoughts.length === 0 &&
          activeStreamingRowIdx >= 0 &&
          activeStreamingRowIdx === rows.length - 1 &&
          rows[activeStreamingRowIdx]?.type === "assistant";
        clearPriorStreaming();
        finalizeOpenTools();
        for (let tIdx = 0; tIdx < thoughts.length; tIdx += 1) {
          const isStreamingThought = Boolean(e.partial && unclosedThinking && tIdx === thoughts.length - 1);
          rows.push({
            type: "thinking",
            id: `${e.id}:think:${tIdx}`,
            text: thoughts[tIdx]!,
            ...(typeof e.ts === "number" && e.ts > 0 ? { ts: e.ts } : {}),
            ...(e.pos ? { pos: e.pos } : {}),
            ...(defaultOpen ? { defaultOpen: true } : {}),
            ...(isStreamingThought ? { streaming: true } : {}),
          });
          if (isStreamingThought) activeStreamingRowIdx = rows.length - 1;
        }
        if (answer.trim()) {
          pendingCommandLabel = null;
          const prevAsst = rows[rows.length - 1];
          if (prevAsst?.type === "assistant" && !e.partial && prevAsst.id !== e.id) {
            const prevNorm = normalizeAssistantDedupText(prevAsst.text);
            const nextNorm = normalizeAssistantDedupText(answer);
            const isPartialToFinalUpgrade = Boolean(
              (wasPrevStreamingAsst || prevAsst.partial) &&
                ((Boolean(e.pos) && prevAsst.pos === e.pos) || nextNorm === prevNorm || (prevNorm.length > 0 && nextNorm.startsWith(prevNorm))),
            );
            const isIdenticalFinalDup =
              !wasPrevStreamingAsst &&
              !prevAsst.partial &&
              canCoalesceFinalDuplicateAssistant(
                {
                  id: prevAsst.id,
                  ts: prevAsst.ts,
                  pos: prevAsst.pos,
                  normText: prevNorm,
                  fromProjectedTool: Boolean(prevAsst.projectedTool),
                },
                { id: e.id, ts: e.ts, pos: e.pos, normText: nextNorm, partial: e.partial },
                MODEL_SWITCH_COALESCE_MS,
              );
            if (isPartialToFinalUpgrade || isIdenticalFinalDup) {
              if (isPartialToFinalUpgrade) {
                prevAsst.id = e.id;
                prevAsst.text = answer;
                prevAsst.ts = e.ts;
                prevAsst.partial = e.partial;
                delete prevAsst.streaming;
                if (e.pos) prevAsst.pos = e.pos;
              }
              if (e.model && !prevAsst.model) prevAsst.model = e.model;
              if (collectBarrierIds && lastBarrierEventIdx >= 0 && lastBarrierRawRowCount === rows.length) {
                if (i < events.length - 1 && !promotionPlan.hasUnconfirmedCall && i >= maxPromotedResultIdx) {
                  lastBarrierEventIdx = i;
                  lastBarrierCallIdCount = seenCallIdsList.length;
                  lastBarrierResultIdCount = seenResultIdsList.length;
                  lastBarrierPromotedScopeCallCount = seenPromotedScopeCallsList.length;
                  lastBarrierAssistantTs = prevAsst.ts || 0;
                  lastBarrierAssistantId = prevAsst.id;
                  lastBarrierAssistantPos = prevAsst.pos;
                  lastBarrierAssistantFromProjectedTool = Boolean(prevAsst.projectedTool);
                  lastBarrierAssistantNormText = normalizeAssistantDedupText(prevAsst.text);
                } else {
                  lastBarrierEventIdx = -1;
                  lastBarrierRawRowCount = 0;
                  lastBarrierAssistantTs = 0;
                  lastBarrierAssistantId = "";
                  lastBarrierAssistantPos = undefined;
                  lastBarrierAssistantFromProjectedTool = false;
                  lastBarrierAssistantNormText = "";
                }
              }
              break;
            }
          }
          rows.push({
            type: "assistant",
            id: e.id,
            text: answer,
            ts: e.ts,
            ...(e.pos ? { pos: e.pos } : {}),
            ...(e.model ? { model: e.model } : {}),
            ...(e.partial !== undefined ? { partial: e.partial } : {}),
            ...(e.partial ? { streaming: true } : {}),
          });
          if (e.partial) activeStreamingRowIdx = rows.length - 1;
          // Only promote a finalized non-tail assistant message as the incremental barrier when no
          // user-visible message tool call is awaiting its confirmation receipt or confirmed later.
          if (
            collectBarrierIds &&
            !e.partial &&
            i < events.length - 1 &&
            !promotionPlan.hasUnconfirmedCall &&
            i >= maxPromotedResultIdx
          ) {
            lastBarrierEventIdx = i;
            lastBarrierRawRowCount = rows.length;
            lastBarrierCallIdCount = seenCallIdsList.length;
            lastBarrierResultIdCount = seenResultIdsList.length;
            lastBarrierPromotedScopeCallCount = seenPromotedScopeCallsList.length;
            lastBarrierAssistantTs = e.ts || 0;
            lastBarrierAssistantId = e.id;
            lastBarrierAssistantPos = e.pos;
            lastBarrierAssistantFromProjectedTool = false;
            lastBarrierAssistantNormText = normalizeAssistantDedupText(answer);
          }
        }
        break;
      }
      case "reasoning":
        if (e.text.trim()) {
          const wasPrevStreamingThink =
            activeStreamingRowIdx >= 0 &&
            activeStreamingRowIdx === rows.length - 1 &&
            rows[activeStreamingRowIdx]?.type === "thinking";
          clearPriorStreaming();
          finalizeOpenTools();
          const prevThink = rows[rows.length - 1];
          if (prevThink?.type === "thinking" && !e.partial && prevThink.id !== e.id) {
            const prevNorm = normalizeAssistantDedupText(prevThink.text);
            const nextNorm = normalizeAssistantDedupText(e.text);
            const isPartialUpgrade = Boolean((wasPrevStreamingThink || prevThink.streaming) && ((Boolean(e.pos) && prevThink.pos === e.pos) || nextNorm === prevNorm || (prevNorm.length > 0 && nextNorm.startsWith(prevNorm))));
            if (isPartialUpgrade) {
              prevThink.id = e.id;
              prevThink.text = e.text;
              delete prevThink.streaming;
              if (e.pos) prevThink.pos = e.pos;
              break;
            }
            if (!wasPrevStreamingThink && !prevThink.streaming && prevNorm === nextNorm) break;
          }
          rows.push({
            type: "thinking",
            id: e.id,
            text: e.text,
            ...(typeof e.ts === "number" && e.ts > 0 ? { ts: e.ts } : {}),
            ...(e.pos ? { pos: e.pos } : {}),
            ...(defaultOpen ? { defaultOpen: true } : {}),
            ...(e.partial ? { streaming: true } : {}),
          });
          if (e.partial) activeStreamingRowIdx = rows.length - 1;
        }
        break;
      case "tool_call": {
        clearPriorStreaming();
        const promoted = hasPromotions ? promotionPlan.promotedByCallIndex.get(i) : undefined;
        if (promoted) {
          pendingCommandLabel = null;
          if (promoted.resultIndex > maxPromotedResultIdx) {
            maxPromotedResultIdx = promoted.resultIndex;
          }
          if (collectBarrierIds && e.call_id) {
            seenPromotedScopeCallsList.push(`${e.session}\u0000${e.call_id}`);
          }
          rows.push({
            type: "assistant",
            id: e.id,
            text: promoted.text.replace(/\r\n?/g, "\n"),
            ts: e.ts,
            ...(e.pos ? { pos: e.pos } : {}),
            projectedTool:
              eventIndexOffset > 0
                ? { ...promoted, resultIndex: promoted.resultIndex + eventIndexOffset }
                : promoted,
          });
          break;
        }
        if (sawResultSinceLastCall) {
          finalizeOpenTools();
        }
        const rowIdx = rows.length;
        pushOpenToolIdx(e.call_id, rowIdx);
        if (collectBarrierIds) seenCallIdsList.push(e.call_id);
        openToolIndices.push(rowIdx);
        if (isQuestionToolName(e.name)) openQuestionCount += 1;
        rows.push({ type: "tool", id: e.id, call: e });
        break;
      }
      case "tool_result": {
        clearPriorStreaming();
        if (collectBarrierIds) {
          seenCallIdsList.push(e.call_id);
          seenResultIdsList.push(e.id);
        }
        if (hasSuppressedResults && promotionPlan.suppressedResultIndices.has(i)) {
          break;
        }
        let matchedIdx = shiftOpenToolIdx(e.call_id);
        let row = matchedIdx == null ? undefined : rows[matchedIdx];
        const matchedOpenById = Boolean(row && row.type === "tool" && !row.result);
        if (!matchedOpenById) {
          // Allow streaming updates to the exact same tool_result event ID without letting a reused
          // `call_id` (e.g. DeepSeek `call_0` in a later turn) overwrite a historical completed step.
          const completedIdx = lastCompletedToolIdxByCallId.get(e.call_id);
          const completedRow = completedIdx == null ? undefined : rows[completedIdx];
          if (completedRow && completedRow.type === "tool" && completedRow.result?.id === e.id) {
            matchedIdx = completedIdx;
            row = completedRow;
          } else {
            matchedIdx = undefined;
            row = undefined;
          }
        }
        // Only scan backward for drifted ask_question results when an open question call exists
        // and the direct call_id did not match an open question call (M1: O(N^2) -> O(N)).
        if (openQuestionCount > 0 && (!matchedOpenById || !row || row.type !== "tool" || !isQuestionToolName(row.call.name))) {
          let recovered: Extract<Row, { type: "tool" }> | undefined;
          let recoveredIdx: number | undefined;
          fallbackScans += 1;
          for (let j = rows.length - 1; j >= 0; j -= 1) {
            fallbackSteps += 1;
            const candidate = rows[j];
            if (
              candidate?.type === "tool" &&
              !candidate.result &&
              !candidate.orphaned &&
              isQuestionToolName(candidate.call.name)
            ) {
              const parsedQ = parseAskQuestionInput(candidate.call.input).questions;
              if (matchAskResult(e.output, parsedQ)) {
                recovered = candidate;
                recoveredIdx = j;
                break;
              }
            }
          }
          if (recovered && recoveredIdx !== undefined) {
            if (matchedOpenById && matchedIdx !== undefined && matchedIdx !== recoveredIdx) {
              const cur = openToolIdxByCallId.get(e.call_id);
              if (cur === undefined) openToolIdxByCallId.set(e.call_id, matchedIdx);
              else if (typeof cur === "number") openToolIdxByCallId.set(e.call_id, [matchedIdx, cur]);
              else cur.unshift(matchedIdx);
            }
            row = recovered;
            matchedIdx = recoveredIdx;
            removeOpenToolIdx(recovered.call.call_id, recoveredIdx);
          }
        }
        if (row && row.type === "tool") {
          if (!row.result && !row.orphaned && isQuestionToolName(row.call.name)) {
            openQuestionCount = Math.max(0, openQuestionCount - 1);
          }
          row.result = e;
          row.orphaned = false;
          if (matchedIdx !== undefined) {
            lastCompletedToolIdxByCallId.set(e.call_id, matchedIdx);
          }
        } else {
          // Orphan tool_result whose tool_call sat before the loaded page: synthesize a paired row (PC parity).
          const synthIdx = rows.length;
          const synthCall: ToolCall = {
            id: e.id,
            session: e.session,
            kind: "tool_call",
            call_id: e.call_id,
            name: e.name || "tool",
            input: undefined,
            ts: e.ts,
            ...(e.pos ? { pos: e.pos } : {}),
          };
          rows.push({ type: "tool", id: e.id, call: synthCall, result: e });
          lastCompletedToolIdxByCallId.set(e.call_id, synthIdx);
        }
        sawResultSinceLastCall = true;
        break;
      }
      case "turn_end": {
        clearPriorStreaming();
        finalizeOpenTools();
        pendingCommandLabel = null;
        const prevIsNonTurnEnd = rows.length > 0 ? rows[rows.length - 1]?.type !== "turn_end" : hasPriorNonTurnEndRow;
        if (prevIsNonTurnEnd) {
          rows.push({ type: "turn_end", id: e.id, ts: e.ts, ...(e.pos ? { pos: e.pos } : {}) });
        }
        break;
      }
      case "system": {
        const parsedOut = parseLocalCommandOutputTag(e.text);
        const cleanBody = (parsedOut?.body ?? e.text).trim();
        if (!cleanBody || isDismissedCommandOutput(cleanBody)) break;
        const subLower = e.subtype?.trim().toLowerCase();
        if (subLower === "session_reset" || subLower === "session_cleared") {
          clearPriorStreaming();
          finalizeOpenTools();
          rows.push({ type: "session_cleared", id: e.id, label: e.summary?.trim() || "已开启新对话", ts: e.ts, ...(e.pos ? { pos: e.pos } : {}) });
          break;
        }
        if (subLower === "compact" || subLower === "checkpoint" || subLower === "compact_boundary") {
          clearPriorStreaming();
          finalizeOpenTools();
          rows.push({ type: "compact_notice", id: e.id, summary: e.summary?.trim() || "上下文已压缩", ts: e.ts, ...(e.pos ? { pos: e.pos } : {}) });
          break;
        }
        if (e.subtype === "command_output" || e.subtype === "command_error" || parsedOut) {
          clearPriorStreaming();
          finalizeOpenTools();
          const isError = e.subtype === "command_error" || Boolean(parsedOut?.isError) || isCommandErrorOutput(cleanBody);
          const rawSummary = e.summary?.trim() || "";
          const carriedLabel =
            pendingCommandLabel && Math.abs(e.ts - pendingCommandLabel.ts) <= 15_000
              ? pendingCommandLabel.name
              : "";
          pendingCommandLabel = null;
          const command =
            rawSummary && rawSummary !== "命令输出" && rawSummary !== "命令失败"
              ? rawSummary
              : carriedLabel || rawSummary || (isError ? "命令失败" : "命令输出");
          const prevCmd = rows[rows.length - 1];
          const prevIsGeneric = prevCmd?.type === "command_result" && (prevCmd.command === "命令输出" || prevCmd.command === "命令失败");
          const nextIsGeneric = command === "命令输出" || command === "命令失败";
          if (
            prevCmd?.type === "command_result" &&
            prevCmd.isError === isError &&
            prevCmd.text === cleanBody &&
            Math.abs(e.ts - prevCmd.ts) <= MODEL_SWITCH_COALESCE_MS &&
            (prevIsGeneric || nextIsGeneric)
          ) {
            if (prevIsGeneric && !nextIsGeneric) prevCmd.command = command;
            break;
          }
          rows.push({
            type: "command_result",
            id: e.id,
            command,
            text: cleanBody,
            isError,
            ts: e.ts,
            ...(e.pos ? { pos: e.pos } : {}),
          });
          break;
        }
        if (e.subtype === "model_switch") {
          const sw = parseModelSwitchEvent(e);
          if (sw) {
            if (!sw.ackOnly || sw.model || sw.thinking) pushModelSwitch(rows, e.id, e.ts, sw);
          } else if (e.summary?.trim() || e.text.trim()) {
            pushModelSwitch(rows, e.id, e.ts, { rawLabel: e.summary?.trim() || e.text.trim() });
          }
          break;
        }
        const sw = parseModelSwitchEvent(e);
        if (sw) {
          const nextOut = lookaheadOutcome(i);
          if (nextOut === "error" || nextOut === "dismissed") break;
          if (!sw.ackOnly || sw.model || sw.thinking) pushModelSwitch(rows, e.id, e.ts, sw);
        } else if (e.text.trim()) {
          rows.push({ type: "system", id: e.id, text: e.text, summary: e.summary?.trim() || systemSummary(e.text), ts: e.ts, ...(e.pos ? { pos: e.pos } : {}) });
        }
        break;
      }
      default:
        break; // usage, turn_start: not shown
    }
  }
  const grouped = groupToolsWithBarrier(rows, mode, lastBarrierEventIdx >= 0 ? lastBarrierRawRowCount : 0);
  const barrierCallIds =
    collectBarrierIds && lastBarrierEventIdx >= 0
      ? new Set(seenCallIdsList.slice(0, lastBarrierCallIdCount))
      : new Set<string>();
  const barrierResultIds =
    collectBarrierIds && lastBarrierEventIdx >= 0
      ? new Set(seenResultIdsList.slice(0, lastBarrierResultIdCount))
      : new Set<string>();
  const barrierPromotedScopeCalls =
    collectBarrierIds && lastBarrierEventIdx >= 0
      ? new Set(seenPromotedScopeCallsList.slice(0, lastBarrierPromotedScopeCallCount))
      : new Set<string>();
  // Because `finalizeOpenTools()` closes all open calls before an assistant barrier, a later turn
  // reusing `call_0` (e.g. DeepSeek) cannot mutate a finalized prefix row; ONLY a tail `tool_result`
  // sharing an already-completed prefix `result.id` can mutate a prefix row.
  if (barrierResultIds.size && seenResultIdsList.slice(lastBarrierResultIdCount).some((id) => barrierResultIds.has(id))) {
    lastBarrierEventIdx = -1;
  }
  return {
    rows: grouped.rows,
    fallbackScans,
    fallbackSteps,
    lastBarrierEventIdx,
    lastBarrierGroupedRowCount: lastBarrierEventIdx >= 0 ? grouped.barrierGroupedRowCount : 0,
    barrierCallIds,
    barrierResultIds,
    barrierPromotedScopeCalls,
    barrierAssistantTs: lastBarrierEventIdx >= 0 ? lastBarrierAssistantTs : 0,
    barrierAssistantId: lastBarrierEventIdx >= 0 ? lastBarrierAssistantId : "",
    barrierAssistantPos: lastBarrierEventIdx >= 0 ? lastBarrierAssistantPos : undefined,
    barrierAssistantFromProjectedTool: lastBarrierEventIdx >= 0 ? lastBarrierAssistantFromProjectedTool : false,
    barrierAssistantNormText: lastBarrierEventIdx >= 0 ? lastBarrierAssistantNormText : "",
  };
}

export function foldEventsWithStats(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): FoldEventsStats {
  const res = foldEventsInternal(events, mode, opts, false, false);
  return {
    rows: res.rows,
    fallbackScans: res.fallbackScans,
    fallbackSteps: res.fallbackSteps,
  };
}

export function foldEvents(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): Row[] {
  return foldEventsWithStats(events, mode, opts).rows;
}

/**
 * Incrementally folds mobile `ConvEvent`s by reusing finalized, immutable prefix `Row`s before the
 * latest clean assistant-message barrier whenever `events` is a prefix extension of `prevCache.prefixEvents`,
 * no appended `tool_result` shares a prefix `result.id`, and no leading tail `assistant_message` can
 * coalesce with the barrier row. Falls back to full folding on rewind, replace, prepend, or mode change.
 * Preserves referential equality (`===`) on historical rows and guarantees structural equivalence with `foldEvents`.
 */
export function foldMobileConvEventsIncremental(
  prevCache: MobileIncrementalFoldCache | null,
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): MobileIncrementalFoldResult {
  const matchAskResult = opts?.isAskResult ?? isAskQuestionResultOutput;
  if (
    prevCache &&
    prevCache.lastEvents === events &&
    prevCache.lastEventCount === events.length &&
    prevCache.mode === mode &&
    prevCache.isAskResult === matchAskResult
  ) {
    return {
      rows: prevCache.lastRows,
      cache: prevCache,
      reusedPrefixRows: prevCache.lastRows.length,
    };
  }

  if (
    prevCache &&
    prevCache.mode === mode &&
    prevCache.isAskResult === matchAskResult &&
    prevCache.prefixEventCount > 0 &&
    events.length >= prevCache.prefixEventCount
  ) {
    let canReuse = true;
    for (let k = 0; k < prevCache.prefixEventCount; k += 1) {
      if (events[k] !== prevCache.prefixEvents[k]) {
        canReuse = false;
        break;
      }
    }
    if (canReuse && (prevCache.prefixResultIds.size > 0 || prevCache.prefixPromotedScopeCalls.size > 0)) {
      for (let k = prevCache.prefixEventCount; k < events.length; k += 1) {
        const ev = events[k]!;
        if (ev.kind === "tool_result") {
          if (
            prevCache.prefixResultIds.has(ev.id) ||
            (ev.call_id && prevCache.prefixPromotedScopeCalls.has(`${ev.session}\u0000${ev.call_id}`))
          ) {
            canReuse = false;
            break;
          }
        }
      }
    }
    if (canReuse) {
      // Guard dual-ID duplicate finalized `assistant_message` coalescing across the barrier boundary
      // via the exact shared predicate `canCoalesceFinalDuplicateAssistant`.
      for (let k = prevCache.prefixEventCount; k < events.length; k += 1) {
        const ev = events[k]!;
        if (ev.kind === "assistant_message") {
          if (!ev.text.trim()) continue;
          const splitRes = splitMobileInlineThinkingInternal(ev.text, { partial: ev.partial });
          const answer = stripMobileInternalAssistantMetaTags(splitRes.answer);
          if (splitRes.thoughts.length === 0 && !answer.trim()) continue;
          // If inline thinking rows are emitted first, `rows[rows.length - 1]` becomes `"thinking"`,
          // breaking adjacency with the barrier assistant row (no coalescing possible).
          if (splitRes.thoughts.length > 0) break;
          if (
            canCoalesceFinalDuplicateAssistant(
              {
                id: prevCache.barrierAssistantId,
                ts: prevCache.barrierAssistantTs,
                pos: prevCache.barrierAssistantPos,
                normText: prevCache.barrierAssistantNormText,
                fromProjectedTool: prevCache.barrierAssistantFromProjectedTool,
              },
              {
                id: ev.id,
                ts: ev.ts,
                pos: ev.pos,
                normText: normalizeAssistantDedupText(answer),
                partial: ev.partial,
              },
              MODEL_SWITCH_COALESCE_MS,
            )
          ) {
            canReuse = false;
          }
          break;
        }
        if (ev.kind === "reasoning") {
          if (ev.text.trim()) break;
          continue;
        }
        if (ev.kind === "user_message") {
          if (
            !ev.synthetic &&
            (parseHcPeerEnvelope(ev.text) || parsePeerProtocolEnvelope(ev.text) || parseStructuredUserBlock(ev.text))
          ) {
            break;
          }
          const sw = parseModelSwitchEvent(ev);
          if (sw) {
            // Model-switch user events may be suppressed by ackOnly or lookahead error/dismissed;
            // continue scanning conservatively rather than prematurely stopping before a duplicate assistant.
            continue;
          }
          if (ev.synthetic) {
            if (ev.text.trim() && (mode === "expanded" || !isMobileHiddenNoise(ev.text, "自动插入"))) break;
            continue;
          }
          if (ev.text.trim() || ev.injected?.trim()) break;
          continue;
        }
        if (ev.kind === "tool_call" || ev.kind === "tool_result" || ev.kind === "turn_end") {
          break;
        }
        if (ev.kind === "system") {
          if (ev.subtype === "peer" && ev.peer) break;
          const parsedOut = parseLocalCommandOutputTag(ev.text);
          const cleanBody = (parsedOut?.body ?? ev.text).trim();
          if (!cleanBody || isDismissedCommandOutput(cleanBody)) continue;
          if (mode !== "expanded" && isMobileHiddenNoise(cleanBody, ev.subtype)) continue;
          const cmdTag = parseSlashCommandTag(ev.text);
          if (ev.subtype === "command" || cmdTag) continue;
          if (ev.subtype === "model_switch") {
            const sw = parseModelSwitchEvent(ev);
            if (sw && sw.ackOnly && !sw.model && !sw.thinking) continue;
            break;
          }
          if (parseModelSwitchEvent(ev)) continue;
          break;
        }
      }
    }
    if (canReuse) {
      const tailEvents = events.slice(prevCache.prefixEventCount);
      const tailRes = foldEventsInternal(tailEvents, mode, opts, true, true, prevCache.prefixEventCount);
      const combinedRows = tailRes.rows.length
        ? [...prevCache.prefixRows, ...tailRes.rows]
        : prevCache.prefixRows;

      let nextCache: MobileIncrementalFoldCache;
      if (tailRes.lastBarrierEventIdx >= 0) {
        const newPrefixEventCount = prevCache.prefixEventCount + tailRes.lastBarrierEventIdx + 1;
        const newPrefixRows = [
          ...prevCache.prefixRows,
          ...tailRes.rows.slice(0, tailRes.lastBarrierGroupedRowCount),
        ];
        let mergedCallIds = prevCache.prefixCallIds;
        if (tailRes.barrierCallIds.size > 0) {
          mergedCallIds = new Set(prevCache.prefixCallIds);
          for (const cid of tailRes.barrierCallIds) mergedCallIds.add(cid);
        }
        let mergedResultIds = prevCache.prefixResultIds;
        if (tailRes.barrierResultIds.size > 0) {
          mergedResultIds = new Set(prevCache.prefixResultIds);
          for (const rid of tailRes.barrierResultIds) mergedResultIds.add(rid);
        }
        let mergedPromotedScopeCalls = prevCache.prefixPromotedScopeCalls;
        if (tailRes.barrierPromotedScopeCalls.size > 0) {
          mergedPromotedScopeCalls = new Set(prevCache.prefixPromotedScopeCalls);
          for (const sc of tailRes.barrierPromotedScopeCalls) mergedPromotedScopeCalls.add(sc);
        }
        nextCache = {
          mode,
          isAskResult: matchAskResult,
          lastEvents: events,
          lastEventCount: events.length,
          lastRows: combinedRows,
          prefixEventCount: newPrefixEventCount,
          prefixEvents: events.slice(0, newPrefixEventCount),
          prefixRows: newPrefixRows,
          prefixCallIds: mergedCallIds,
          prefixResultIds: mergedResultIds,
          prefixPromotedScopeCalls: mergedPromotedScopeCalls,
          barrierAssistantTs: tailRes.barrierAssistantTs,
          barrierAssistantId: tailRes.barrierAssistantId,
          barrierAssistantPos: tailRes.barrierAssistantPos,
          barrierAssistantFromProjectedTool: tailRes.barrierAssistantFromProjectedTool,
          barrierAssistantNormText: tailRes.barrierAssistantNormText,
        };
      } else {
        nextCache = {
          ...prevCache,
          lastEvents: events,
          lastEventCount: events.length,
          lastRows: combinedRows,
        };
      }
      return {
        rows: combinedRows,
        cache: nextCache,
        reusedPrefixRows: prevCache.prefixRows.length,
      };
    }
  }

  const full = foldEventsInternal(events, mode, opts, false, true);
  const prefixEventCount = full.lastBarrierEventIdx >= 0 ? full.lastBarrierEventIdx + 1 : 0;
  const cache: MobileIncrementalFoldCache = {
    mode,
    isAskResult: matchAskResult,
    lastEvents: events,
    lastEventCount: events.length,
    lastRows: full.rows,
    prefixEventCount,
    prefixEvents: prefixEventCount > 0 ? events.slice(0, prefixEventCount) : [],
    prefixRows: prefixEventCount > 0 ? full.rows.slice(0, full.lastBarrierGroupedRowCount) : [],
    prefixCallIds: prefixEventCount > 0 ? full.barrierCallIds : new Set(),
    prefixResultIds: prefixEventCount > 0 ? full.barrierResultIds : new Set(),
    prefixPromotedScopeCalls: prefixEventCount > 0 ? full.barrierPromotedScopeCalls : new Set(),
    barrierAssistantTs: prefixEventCount > 0 ? full.barrierAssistantTs : 0,
    barrierAssistantId: prefixEventCount > 0 ? full.barrierAssistantId : "",
    barrierAssistantPos: prefixEventCount > 0 ? full.barrierAssistantPos : undefined,
    barrierAssistantFromProjectedTool: prefixEventCount > 0 ? full.barrierAssistantFromProjectedTool : false,
    barrierAssistantNormText: prefixEventCount > 0 ? full.barrierAssistantNormText : "",
  };
  return {
    rows: full.rows,
    cache,
    reusedPrefixRows: 0,
  };
}

const MOBILE_CONCAT_THOUGHT_BOLD_RE = /([^\s*])\*\*\*\*(?=[^\s*])/g;

function stripMobileLeadingThoughtSignatures(text: string): string {
  const len = text.length;
  if (len < 23 || !text.includes("<")) return text;
  let pos = 0;
  let lower: string | null = null;
  let stripped = false;
  while (pos < len) {
    let ws = pos;
    while (ws < len) {
      const c = text.charCodeAt(ws);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      ws += 1;
    }
    if (ws >= len || text.charCodeAt(ws) !== 60) break;
    if (lower === null) lower = text.toLowerCase();
    if (!lower.startsWith("<signature>", ws)) break;
    const closeIdx = lower.indexOf("</signature>", ws + 11);
    if (closeIdx < 0) break;
    pos = closeIdx + 12;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      pos += 1;
    }
    stripped = true;
  }
  return stripped ? text.slice(pos) : text;
}

function cleanMobileThoughtLinesForPreview(raw: string): string {
  const stripped = stripMobileLeadingThoughtSignatures(raw);
  if (!stripped) return "";
  const split = stripped.includes("****") ? stripped.replace(MOBILE_CONCAT_THOUGHT_BOLD_RE, "$1**\n\n**") : stripped;
  const out: string[] = [];
  for (const line of split.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const noBold = t.includes("**") ? t.replace(/\*\*/g, "").trim() : t;
    if (!noBold) continue;
    const clean = noBold.charCodeAt(0) === 35 ? noBold.replace(/^#+\s+/, "").trim() : noBold;
    if (clean) out.push(clean);
  }
  return out.join("\n");
}

/** Fold runs of tool calls + adjacent thinking/system steps chronologically in standard/compact mode. */
function groupToolsWithBarrier(
  rows: Row[],
  mode: ChatDisplayMode,
  barrierRawRowCount = 0,
): { rows: Row[]; barrierGroupedRowCount: number } {
  const out: Row[] = [];
  let barrierGroupedRowCount = 0;
  let pending: Array<Extract<Row, { type: "tool" | "thinking" | "system" }>> = [];
  const flush = () => {
    if (!pending.length) return;
    const tools = pending.filter((r): r is Extract<Row, { type: "tool" }> => r.type === "tool");
    const thoughts = pending.filter((r): r is Extract<Row, { type: "thinking" }> => r.type === "thinking").map((r) => r.text);
    const notes = pending
      .filter((r): r is Extract<Row, { type: "system" }> => r.type === "system")
      .map((r) => ({ summary: r.summary, text: r.text }));
    const entries: MobileTurnEntry[] = pending.map((r) =>
      r.type === "tool"
        ? { kind: "tool", item: r }
        : r.type === "thinking"
          ? { kind: "thinking", id: r.id, text: r.text, ...(r.streaming ? { streaming: true } : {}) }
          : { kind: "note", id: r.id, summary: r.summary, text: r.text },
    );
    const streamingThinking = entries.some((en) => en.kind === "thinking" && en.streaming);
    const rawLatestThought = thoughts.length ? thoughts[thoughts.length - 1] : undefined;
    const latestThought = rawLatestThought ? cleanMobileThoughtLinesForPreview(rawLatestThought) || undefined : undefined;
    let groupTs: number | undefined;
    let groupPos: string | undefined;
    let groupEndPos: string | undefined;
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i]!;
      const p = item.type === "tool" ? (item.call.pos ?? item.result?.pos) : item.pos;
      if (p) {
        groupPos = p;
        break;
      }
    }
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const item = pending[i]!;
      if (!groupEndPos) {
        const ep = item.type === "tool" ? (item.result?.pos ?? item.call.pos) : item.pos;
        if (ep) groupEndPos = ep;
      }
      if (groupTs === undefined) {
        const t =
          item.type === "tool"
            ? (item.result?.ts ?? item.call.ts)
            : item.type === "thinking"
              ? item.ts
              : item.type === "system"
                ? item.ts
                : undefined;
        if (typeof t === "number" && t > 0) {
          groupTs = t;
        }
      }
      if (groupTs !== undefined && groupEndPos) break;
    }
    if (tools.length === 0 && thoughts.length <= 1 && notes.length === 0) {
      out.push(...pending);
    } else if (tools.length === 0 && (mode === "expanded" || (notes.length > 0 && thoughts.length === 0))) {
      out.push(...pending);
    } else if (tools.length === 1 && thoughts.length === 0 && notes.length === 0) {
      out.push(tools[0]!);
    } else {
      out.push({
        type: "tools",
        id: `g-${pending[0]!.id}`,
        items: tools,
        ...(thoughts.length ? { thoughts } : {}),
        ...(notes.length ? { notes } : {}),
        entries,
        ...(latestThought ? { latestThought } : {}),
        ...(streamingThinking ? { streamingThinking: true } : {}),
        ...(mode === "expanded" ? { defaultOpen: true } : {}),
        ...(groupTs !== undefined ? { ts: groupTs } : {}),
        ...(groupPos ? { pos: groupPos } : {}),
        ...(groupEndPos ? { endPos: groupEndPos } : {}),
      });
    }
    pending = [];
  };
  for (let rawIdx = 0; rawIdx < rows.length; rawIdx += 1) {
    const r = rows[rawIdx]!;
    if (r.type === "tool" || (mode !== "expanded" && r.type === "system") || (mode === "compact" && r.type === "thinking")) {
      pending.push(r);
    } else {
      flush();
      out.push(r);
      if (barrierRawRowCount > 0 && rawIdx === barrierRawRowCount - 1) {
        barrierGroupedRowCount = out.length;
      }
    }
  }
  flush();
  // Annotate `hasFollowingAssistant` + category summary on folded tool groups (PC parity).
  let sawAssistantAfter = false;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const r = out[i]!;
    if (r.type === "assistant") {
      sawAssistantAfter = true;
    } else if (r.type === "tools") {
      const hasRunningTool = r.items.some((t) => !t.result && !t.orphaned);
      const activeGroup = hasRunningTool || Boolean(r.streamingThinking);
      if (sawAssistantAfter && !activeGroup) {
        r.hasFollowingAssistant = true;
      }
      if (r.items.length > 0) {
        const cat = summarizeMobileCategoryCounts(r.items);
        if (cat) r.categorySummary = cat;
      }
    }
  }
  return { rows: out, barrierGroupedRowCount };
}

/** Short-circuits to exact `liveEvents` reference when `older` is empty (M1). */
function convEventSemanticKey(e: ConvEvent): string | null {
  if (!e.pos) return null;
  if (e.kind === "assistant_message" || e.kind === "reasoning") {
    return `${e.pos}\u0000${e.kind}\u0000${normalizeAssistantDedupText(e.text)}`;
  }
  if (e.kind === "user_message") {
    const compact = e.text.replace(USER_ECHO_WHITESPACE_RE, "");
    return `${e.pos}\u0000${e.kind}\u0000${compact}`;
  }
  return null;
}

function isMonotonicConvEvents(list: readonly ConvEvent[]): boolean {
  for (let i = 1; i < list.length; i += 1) {
    if (compareConvEvents(list[i - 1]!, list[i]!) > 0) return false;
  }
  return true;
}

let lastCombineCache: { older: ConvEvent[]; dedupOlder: ConvEvent[]; liveHead: ConvEvent; liveLen: number } | null = null;
export function combineOlderAndLiveEvents(older: ConvEvent[], liveEvents: ConvEvent[]): ConvEvent[] {
  if (older.length === 0) return liveEvents;
  if (liveEvents.length === 0) return older;
  const droppedWatermark = getTrimmedLiveDroppedWatermark(liveEvents);
  if (droppedWatermark && compareConvEventsSafe(older[older.length - 1]!, droppedWatermark) < 0) {
    // Live buffer evicted head entries newer than `older.at(-1)`: drop the disconnected older slice
    // rather than stitching across a vanished middle gap.
    return liveEvents;
  }
  if (
    lastCombineCache &&
    lastCombineCache.older === older &&
    lastCombineCache.liveHead === liveEvents[0] &&
    liveEvents.length >= lastCombineCache.liveLen &&
    lastCombineCache.dedupOlder.length > 0 &&
    compareConvEvents(lastCombineCache.dedupOlder[lastCombineCache.dedupOlder.length - 1]!, liveEvents[0]!) < 0
  ) {
    const tailMonotonic = liveEvents.length < 2 || compareConvEvents(liveEvents[liveEvents.length - 2]!, liveEvents[liveEvents.length - 1]!) <= 0;
    if (tailMonotonic) {
      lastCombineCache = { older, dedupOlder: lastCombineCache.dedupOlder, liveHead: liveEvents[0]!, liveLen: liveEvents.length };
      return [...lastCombineCache.dedupOlder, ...liveEvents];
    }
  }
  const seenIds = new Set<string>();
  const seenSem = new Set<string>();
  for (let i = 0; i < liveEvents.length; i += 1) {
    const e = liveEvents[i]!;
    seenIds.add(e.id);
    const sk = convEventSemanticKey(e);
    if (sk) seenSem.add(sk);
  }
  const dedupOlder: ConvEvent[] = [];
  for (let i = 0; i < older.length; i += 1) {
    const e = older[i]!;
    if (seenIds.has(e.id)) continue;
    const sk = convEventSemanticKey(e);
    if (sk && seenSem.has(sk)) continue;
    seenIds.add(e.id);
    if (sk) seenSem.add(sk);
    dedupOlder.push(e);
  }
  if (dedupOlder.length === 0) return liveEvents;
  const combined = [...dedupOlder, ...liveEvents];
  const sorted = isMonotonicConvEvents(combined) ? combined : combined.sort(compareConvEvents);
  if (sorted === combined && compareConvEvents(dedupOlder[dedupOlder.length - 1]!, liveEvents[0]!) < 0) {
    lastCombineCache = { older, dedupOlder, liveHead: liveEvents[0]!, liveLen: liveEvents.length };
  }
  return sorted;
}

/** Determines the next older pagination cursor and stops cleanly on empty or non-advancing pages. */
export function resolveMobileOlderPageNext(input: {
  more?: boolean;
  nextBefore?: string | null;
  beforeCursor?: string | null;
  eventCount: number;
  fallbackPos?: string | null;
  allowFilteredEmpty?: boolean;
}): string | null {
  if (!input.more) return null;
  if (input.eventCount <= 0 && !input.allowFilteredEmpty) return null;
  const rawNext = typeof input.nextBefore === "string" && input.nextBefore.trim() ? input.nextBefore.trim() : null;
  const rawFallback =
    input.eventCount > 0 && typeof input.fallbackPos === "string" && input.fallbackPos.trim()
      ? input.fallbackPos.trim()
      : null;
  const candidate = rawNext ?? rawFallback;
  if (!candidate) return null;
  if (typeof input.beforeCursor === "string" && candidate === input.beforeCursor.trim()) return null;
  return candidate;
}

/** Guards Mobile `onEndReached` history paging against duplicate requests and failed-cursor retry storms. */
export function shouldTriggerMobileLoadOlder(input: {
  more?: boolean;
  busy: boolean;
  cursor: string | null | undefined;
  failedCursor: string | null | undefined;
}): boolean {
  if (!input.more || input.busy) return false;
  const cursor = typeof input.cursor === "string" ? input.cursor.trim() : "";
  if (!cursor) return false;
  if (typeof input.failedCursor === "string" && input.failedCursor.trim() === cursor) return false;
  return true;
}

/** Deduplicates overlapping/retried older pagination batches before prepending (CLI-P1-07). */
export function prependOlderEvents(prevOlder: ConvEvent[], incoming: ConvEvent[]): ConvEvent[] {
  if (incoming.length === 0) return prevOlder;
  if (prevOlder.length > 0 && isMonotonicConvEvents(incoming) && compareConvEvents(incoming[incoming.length - 1]!, prevOlder[0]!) < 0) {
    // Fast O(N) disjoint monotonic prepend: avoids re-sorting all loaded history and keeps prevOlder refs intact.
    const prevIds = new Set<string>();
    const prevSem = new Set<string>();
    for (let i = 0; i < prevOlder.length; i += 1) {
      const e = prevOlder[i]!;
      prevIds.add(e.id);
      const sk = convEventSemanticKey(e);
      if (sk) prevSem.add(sk);
    }
    let clean = true;
    const incomingIds = new Set<string>();
    const incomingSem = new Set<string>();
    for (let i = 0; i < incoming.length; i += 1) {
      const e = incoming[i]!;
      const sk = convEventSemanticKey(e);
      if (prevIds.has(e.id) || incomingIds.has(e.id) || (sk && (prevSem.has(sk) || incomingSem.has(sk)))) {
        clean = false;
        break;
      }
      incomingIds.add(e.id);
      if (sk) incomingSem.add(sk);
    }
    if (clean) return [...incoming, ...prevOlder];
  }
  const seenIds = new Set<string>();
  const seenSem = new Set<string>();
  const out: ConvEvent[] = [];
  const pushUnique = (e: ConvEvent) => {
    if (seenIds.has(e.id)) return;
    const sk = convEventSemanticKey(e);
    if (sk && seenSem.has(sk)) return;
    seenIds.add(e.id);
    if (sk) seenSem.add(sk);
    out.push(e);
  };
  for (let i = 0; i < incoming.length; i += 1) pushUnique(incoming[i]!);
  for (let i = 0; i < prevOlder.length; i += 1) pushUnique(prevOlder[i]!);
  return isMonotonicConvEvents(out) ? out : out.sort(compareConvEvents);
}

export interface ReconcileMobilePageResult {
  action: "replace" | "merge";
  events: ConvEvent[];
  resetOlder: boolean;
}

/**
 * Reconciles an incoming latest `session.events` page against existing `liveEvents`:
 * - Handles compound `pos` strings (`120:c0`, `120#1`) via `compareConvEvents` (never `/^\d+$/`).
 * - Detects forward non-overlapping gaps and replaces cleanly (resets `older`).
 * - Detects in-place `/rewind` truncations or re-indexed transcripts (zero shared IDs or stale
 *   post-tail events when `nextMore === false`) and replaces cleanly instead of unioning stale + new IDs.
 * - Preserves fresh SSE events that are moments ahead of a slightly older poll response.
 */
export function reconcileMobileSessionPage(
  prevEvents: ConvEvent[],
  incomingPage: ConvEvent[],
  opts?: { prevMore?: boolean; nextMore?: boolean; forceReplace?: boolean; now?: number; sseGraceMs?: number },
): ReconcileMobilePageResult {
  const incoming = incomingPage.length > 0 ? mergeEvents([], incomingPage) : [];
  if (opts?.forceReplace) {
    return { action: "replace", events: incoming, resetOlder: true };
  }
  if (prevEvents.length === 0) {
    return { action: "replace", events: incoming, resetOlder: true };
  }
  if (incoming.length === 0) {
    if (opts?.nextMore === false) {
      return { action: "replace", events: [], resetOlder: true };
    }
    return { action: "merge", events: prevEvents, resetOlder: false };
  }

  const prevIds = new Set<string>();
  for (let i = 0; i < prevEvents.length; i += 1) prevIds.add(prevEvents[i]!.id);
  const incomingIds = new Set<string>();
  let sharedIds = 0;
  for (let i = 0; i < incoming.length; i += 1) {
    const id = incoming[i]!.id;
    incomingIds.add(id);
    if (prevIds.has(id)) sharedIds += 1;
  }

  const prevLast = prevEvents[prevEvents.length - 1]!;
  const nextFirst = incoming[0]!;
  const nextLast = incoming[incoming.length - 1]!;

  // 1. Non-overlapping forward gap (e.g. phone slept past an entire page of events)
  if (sharedIds === 0 && compareConvEvents(prevLast, nextFirst) < 0) {
    return { action: "replace", events: incoming, resetOlder: true };
  }

  // 2. Rewritten / re-indexed / rewound transcript sharing ZERO IDs with previous buffer
  if (sharedIds === 0 && compareConvEvents(nextFirst, prevLast) <= 0) {
    return { action: "replace", events: incoming, resetOlder: true };
  }

  // 3. Same-ID in-place rewind / truncation or mid-range rewrite
  if (sharedIds > 0) {
    // Mid-range disappearance: an event inside [nextFirst, nextLast] was removed in the authoritative page.
    let midRangeDropped = false;
    let trailingStale = false;
    const now = opts?.now ?? Date.now();
    const graceMs = opts?.sseGraceMs ?? 8_000;
    for (let i = 0; i < prevEvents.length; i += 1) {
      const e = prevEvents[i]!;
      if (incomingIds.has(e.id)) continue;
      const cmpFirst = compareConvEvents(e, nextFirst);
      const cmpLast = compareConvEvents(e, nextLast);
      if (cmpFirst >= 0 && cmpLast <= 0) {
        midRangeDropped = true;
        break;
      }
      if (cmpLast > 0 && opts?.nextMore === false) {
        // Distinguish real rewind truncation from fresh SSE frames that arrived moments before this poll.
        const ageMs = e.ts > 0 ? now - e.ts : Infinity;
        if (ageMs > graceMs) {
          trailingStale = true;
          break;
        }
      }
    }
    if (midRangeDropped || trailingStale) {
      return { action: "replace", events: incoming, resetOlder: true };
    }
  }

  return { action: "merge", events: mergeEvents(prevEvents, incoming), resetOlder: false };
}

function unescapeMobileShellPath(s: string): string {
  return s.replace(/\\([ ()[\]'"])/g, "$1");
}

function normalizeMobileFuzzyText(s: string): string {
  return s
    .replace(/[\s\u200B-\u200D\uFEFF\u2060\u00AD]+/g, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

function approxSameMobileLongText(aRaw: string, bRaw: string): boolean {
  const a = normalizeMobileFuzzyText(aRaw);
  const b = normalizeMobileFuzzyText(bRaw);
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen < 24 || minLen / maxLen < 0.85) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const head = Math.min(18, Math.floor(minLen * 0.35));
  const tail = Math.min(18, Math.floor(minLen * 0.35));
  return a.slice(0, head) === b.slice(0, head) && a.slice(-tail) === b.slice(-tail);
}

function pendingMatchesTerminalText(qText: string, send: PendingSend): boolean {
  const hasFiles = Boolean(send.pictures?.length || send.uploadedPaths?.length);
  if (sameMessage(qText, send.text, hasFiles)) return true;
  if (send.deliveredText) {
    if (sameMessage(qText, send.deliveredText, hasFiles)) return true;
    if (sameMessage(unescapeMobileShellPath(qText), send.deliveredText, hasFiles)) return true;
  }
  if (send.uploadedPaths?.length) {
    const composed = textWithFiles(send.text, send.uploadedPaths);
    if (sameMessage(qText, composed, true)) return true;
    if (sameMessage(unescapeMobileShellPath(qText), composed, true)) return true;
    const unescaped = unescapeMobileShellPath(qText);
    if (send.uploadedPaths.some((p) => p.trim() && unescaped.includes(p.trim()))) return true;
  }
  if (approxSameMobileLongText(qText, send.text)) return true;
  return false;
}

const MOBILE_INTERNAL_META_XML_RE = /<(?:citation_entries|rollout_ids)>[\s\S]*?<\/(?:citation_entries|rollout_ids)>/gi;

function stripMobileInternalAssistantMetaTags(raw: string): string {
  if (!raw || (!raw.includes("<citation_entries>") && !raw.includes("<rollout_ids>"))) return raw;
  const parts = raw.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]!.replace(MOBILE_INTERNAL_META_XML_RE, "");
  }
  return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function matchesMobileEllipsizedOrCoalesced(rowText: string, candidateText: string): boolean {
  const trimmed = candidateText.trim();
  if (!trimmed || trimmed.startsWith("/")) return false;
  const norm = (s: string) => s.replace(/[\s\u200B-\u200D\uFEFF\u2060\u00AD]+/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const hay = norm(rowText);
  if (!hay) return false;
  if (/(?:\.{3,}|…)\s*$/.test(trimmed)) {
    const prefix = norm(trimmed.replace(/(?:\.{3,}|…)\s*$/, "").trim());
    if (prefix.length >= 10) {
      const idx = hay.indexOf(prefix);
      if (idx === 0 || (idx > 0 && /[。！？.!?；;：:\n\r]/.test(hay[idx - 1]!))) return true;
    }
  }
  const needle = norm(trimmed);
  if (needle.length >= 8 && hay.length > needle.length) {
    const idx = hay.indexOf(needle);
    if (idx === 0 || idx + needle.length === hay.length) return true;
  }
  return false;
}

/**
 * Filters terminal-side queued items (`agent.queuedItems`) that are already visible as an
 * active pending bubble, in the app queue, or in recent persisted user turns (exact PC
 * `filterTerminalQueuedItems` parity).
 */
export function filterMobileTerminalQueuedItems(
  rawItems: readonly string[],
  pendingShown: readonly PendingSend[],
  queuedTexts: readonly string[] = [],
  foldedRows?: readonly Row[],
): string[] {
  if (!rawItems.length) return [];
  const recentUsers = foldedRows
    ? foldedRows.slice(-8).filter((r): r is Extract<Row, { type: "user" }> => r.type === "user")
    : [];
  const latestUser = recentUsers.length > 0 ? recentUsers[recentUsers.length - 1] : undefined;
  const lastFoldedRow = foldedRows && foldedRows.length > 0 ? foldedRows[foldedRows.length - 1] : undefined;
  const turnCompletedAtTail = lastFoldedRow?.type === "turn_end";
  const hasRecentImageOrAttach =
    pendingShown.some((u) => Boolean(u.pictures?.length || u.uploadedPaths?.length)) ||
    Boolean(
      latestUser &&
        (latestUser.pictures?.length ||
          splitFiles(latestUser.text).count > 0 ||
          /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)(?![a-zA-Z0-9_-])/i.test(latestUser.text)),
    );
  const siblingMatchedRecent = rawItems.some((item) => {
    const t = item.trim();
    if (!t || /^(?:图片|附件)\s*[×x]\s*\d+$/i.test(t)) return false;
    return (
      pendingShown.some((u) => pendingMatchesTerminalText(item, u)) ||
      recentUsers.some(
        (r) =>
          sameMessage(item, r.text) ||
          sameMessage(unescapeMobileShellPath(item), r.text) ||
          approxSameMobileLongText(item, r.text),
      )
    );
  });

  return rawItems.filter((qText) => {
    const trimmed = qText.trim();
    if (!trimmed) return false;
    if (/^(?:图片|附件)\s*[×x]\s*\d+$/i.test(trimmed) && (hasRecentImageOrAttach || turnCompletedAtTail || siblingMatchedRecent)) {
      return false;
    }
    if (pendingShown.some((u) => pendingMatchesTerminalText(qText, u))) return false;
    if (queuedTexts.some((q) => sameMessage(qText, q))) return false;
    if (
      recentUsers.some(
        (r) =>
          sameMessage(qText, r.text) ||
          sameMessage(unescapeMobileShellPath(qText), r.text) ||
          approxSameMobileLongText(qText, r.text) ||
          matchesMobileEllipsizedOrCoalesced(r.text, qText),
      )
    ) {
      return false;
    }
    return true;
  });
}

function rowTimestamp(r: Row): number {
  if ("ts" in r && typeof r.ts === "number" && r.ts > 0) return r.ts;
  if (r.type === "tool") return r.result?.ts ?? r.call.ts ?? 0;
  return 0;
}

function normalizeCmdHead(cmd: string): string {
  return cmd.trim().toLowerCase().split(/\s+/)[0] ?? "";
}

function normalizeCompactBody(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function isCapturedDuplicateOfTranscript(
  cap: CapturedMobileCommand,
  transcriptResults: readonly Extract<Row, { type: "command_result" }>[],
): Extract<Row, { type: "command_result" }> | null {
  if (!transcriptResults.length) return null;
  const capHead = normalizeCmdHead(cap.command);
  const capBody = normalizeCompactBody(cap.output);
  for (const r of transcriptResults) {
    const withinWindow = r.ts === 0 || Math.abs(r.ts - cap.ts) <= 30_000;
    if (!withinWindow) continue;
    const rowHead = normalizeCmdHead(r.command);
    if (capHead && rowHead && capHead === rowHead) return r;
    const rowBody = normalizeCompactBody(r.text);
    if (capBody && rowBody) {
      if (capBody === rowBody) return r;
      const sample = capBody.slice(0, 48);
      if (sample.length >= 12 && rowBody.includes(sample)) return r;
      const rowSample = rowBody.slice(0, 48);
      if (rowSample.length >= 12 && capBody.includes(rowSample)) return r;
    }
  }
  return null;
}

/**
 * Builds the inverted (newest-first) row array for `SessionChatView`:
 * - Reconciles user echoes with stable PendingSend keys & thumbnails
 * - Deduplicates ephemeral `capturedCommands` against transcript `command_result` rows
 *   (eliminating Claude `/cost` & `/context` double cards)
 * - Interleaves surviving `capturedCommands` chronologically by `ts` instead of bottom-only append
 * - Inserts a clean `"已开启新对话"` divider when `clearedNotice` is present
 */
export function interleaveMobileRows(args: {
  folded: readonly Row[];
  sends: Followed;
  agentKey: string;
  capturedCommands?: readonly CapturedMobileCommand[];
  terminalQueuedItems?: readonly string[];
  clearedNotice?: MobileSessionResetNotice | null;
  hostClockOffsetMs?: number;
}): Row[] {
  const { folded, sends, agentKey, capturedCommands, terminalQueuedItems, clearedNotice, hostClockOffsetMs } = args;

  const transcriptCommandResults: Extract<Row, { type: "command_result" }>[] = [];
  const upgradedCommandTitles = new Map<string, string>();
  for (const r of folded) {
    if (r.type === "command_result") transcriptCommandResults.push(r);
  }

  const survivingCaps: CapturedMobileCommand[] = [];
  if (capturedCommands?.length) {
    for (const c of capturedCommands) {
      const dup = isCapturedDuplicateOfTranscript(c, transcriptCommandResults);
      if (dup) {
        if ((dup.command === "命令输出" || dup.command === "命令失败") && c.command.trim()) {
          upgradedCommandTitles.set(dup.id, c.command.trim());
        }
        continue;
      }
      survivingCaps.push(c);
    }
  }

  const baseChrono: Row[] = folded.map((r): Row => {
    if (r.type === "user") {
      const x = sends.echoes.get(r.id);
      return x ? { ...r, id: x.id, eventId: r.id, pictures: x.pictures } : r;
    }
    if (r.type === "command_result") {
      const upgraded = upgradedCommandTitles.get(r.id);
      return upgraded ? { ...r, command: upgraded } : r;
    }
    return r;
  });

  // Insert surviving captured commands chronologically by `ts`.
  const capQueue = [...survivingCaps].sort((a, b) => a.ts - b.ts);
  let capIdx = 0;
  const interleaved: Row[] = [];
  let clearedInserted = false;
  const shouldInsertCleared = Boolean(clearedNotice);

  const pushCleared = () => {
    if (!clearedNotice || clearedInserted) return;
    clearedInserted = true;
    interleaved.push({
      type: "session_cleared",
      id: `cleared-${clearedNotice.seq}`,
      label: clearedNotice.notice || "已开启新对话",
      ts: clearedNotice.boundaryTs,
    });
  };

  for (let i = 0; i < baseChrono.length; i += 1) {
    const r = baseChrono[i]!;
    const rTs = rowTimestamp(r);
    if (shouldInsertCleared && !clearedInserted && rTs > 0 && rTs >= clearedNotice!.boundaryTs) {
      pushCleared();
    }
    while (capIdx < capQueue.length && rTs > 0 && capQueue[capIdx]!.ts <= rTs) {
      const c = capQueue[capIdx++]!;
      interleaved.push({
        type: "command_result",
        id: c.id,
        captureId: c.id,
        command: c.command,
        text: c.output,
        isError: c.isError,
        panelState: c.panelState,
        ts: c.ts,
      });
    }
    interleaved.push(r);
  }

  if (shouldInsertCleared && !clearedInserted) {
    pushCleared();
  }

  while (capIdx < capQueue.length) {
    const c = capQueue[capIdx++]!;
    interleaved.push({
      type: "command_result",
      id: c.id,
      captureId: c.id,
      command: c.command,
      text: c.output,
      isError: c.isError,
      panelState: c.panelState,
      ts: c.ts,
    });
  }

  const toPendingRow = (x: PendingSend): Extract<Row, { type: "pending" }> => ({
    type: "pending",
    id: x.id,
    text: x.text,
    ts: x.ts,
    pictures: x.pictures,
    send: x,
    agentKey,
  });

  let chronoOut = interleaveMobilePendingSends({
    interleaved,
    shown: sends.shown,
    echoes: sends.echoes,
    rowTimestamp,
    toPendingRow,
    hostClockOffsetMs,
  });

  if (terminalQueuedItems?.length) {
    if (chronoOut === interleaved) chronoOut = interleaved.slice();
    for (let idx = 0; idx < terminalQueuedItems.length; idx += 1) {
      const text = terminalQueuedItems[idx]!;
      chronoOut.push({ type: "terminal_queued", id: `term-q-${idx}-${text.slice(0, 24)}`, text });
    }
  }

  // Defensive FlashList key uniqueness pass (keeps last copy if a duplicate id somehow survived).
  const seenRowIds = new Set<string>();
  const uniqueInverted: Row[] = [];
  for (let i = chronoOut.length - 1; i >= 0; i -= 1) {
    const r = chronoOut[i]!;
    if (seenRowIds.has(r.id)) continue;
    seenRowIds.add(r.id);
    uniqueInverted.push(r);
  }
  return uniqueInverted;
}

/**
 * Annotates the newest live-turn row in Mobile's inverted FlashList when `working` is true,
 * scanning past trailing queued outgoing user/pending/command overlay rows so queueing a
 * follow-up message never kills active streaming on the row beneath it, while preserving exact
 * `===` references on all historical rows.
 */
export function markMobileTailStreaming(invertedRows: Row[], working: boolean): Row[] {
  if (!working || invertedRows.length === 0) return invertedRows;
  let targetIdx = -1;
  for (let i = 0; i < invertedRows.length; i += 1) {
    const r = invertedRows[i]!;
    if (
      r.type === "pending" ||
      r.type === "terminal_queued" ||
      r.type === "command_result"
    ) {
      continue;
    }
    targetIdx = i;
    break;
  }
  if (targetIdx < 0) return invertedRows;
  const head = invertedRows[targetIdx]!;
  if (head.type === "thinking") {
    if (head.streaming) return invertedRows;
    const next = invertedRows.slice();
    next[targetIdx] = { ...head, streaming: true };
    return next;
  }
  if (head.type === "assistant") {
    if (head.partial === false || head.streaming || head.liveTail) return invertedRows;
    const next = invertedRows.slice();
    next[targetIdx] = { ...head, liveTail: true };
    return next;
  }
  if (head.type === "tools" && head.entries?.length) {
    const lastEntry = head.entries[head.entries.length - 1];
    const hasRunningTool = head.items.some((t) => !t.result && !t.orphaned);
    if (lastEntry?.kind === "thinking" && !hasRunningTool && (!head.streamingThinking || !lastEntry.streaming)) {
      const nextEntries = head.entries.slice();
      nextEntries[nextEntries.length - 1] = { ...lastEntry, streaming: true };
      const next = invertedRows.slice();
      next[targetIdx] = { ...head, entries: nextEntries, streamingThinking: true };
      return next;
    }
  }
  return invertedRows;
}

/**
 * Marks at most ONE row — the single newest content row in an inverted mobile chat list —
 * with `freshLive: true` and a session-scoped `streamKey`. Earlier rows above tool calls
 * or later turns are strictly finalized and never replay or show simultaneous live carets.
 */
export function applyMobileSingleTailFreshLive(
  invertedRows: Row[],
  freshLiveIds: ReadonlySet<string> | undefined,
  isVisible: boolean,
  scopeKey: string,
  isWorking = true,
): Row[] {
  if (!freshLiveIds?.size || !isVisible || invertedRows.length === 0) return invertedRows;
  let tailIdx = -1;
  for (let i = 0; i < invertedRows.length; i += 1) {
    const t = invertedRows[i]!.type;
    if (
      t === "pending" ||
      t === "terminal_queued" ||
      t === "turn_end" ||
      t === "model_switch" ||
      t === "command_result"
    ) {
      continue;
    }
    tailIdx = i;
    break;
  }
  if (tailIdx < 0) return invertedRows;
  const head = invertedRows[tailIdx]!;
  if (head.type === "assistant" && freshLiveIds.has(head.id)) {
    const liveInProgress = Boolean(isWorking || head.streaming || head.partial === true) && head.partial !== false;
    if (!liveInProgress) return invertedRows;
    const next = invertedRows.slice();
    next[tailIdx] = { ...head, freshLive: true, streamKey: scopeKey ? `${scopeKey}:${head.id}` : head.id };
    return next;
  }
  if (head.type === "thinking" && freshLiveIds.has(head.id)) {
    const liveInProgress = Boolean(isWorking || head.streaming);
    if (!liveInProgress) return invertedRows;
    const next = invertedRows.slice();
    next[tailIdx] = { ...head, freshLive: true, streamKey: scopeKey ? `${scopeKey}:${head.id}` : head.id };
    return next;
  }
  if (head.type === "tools" && head.entries?.length) {
    const lastEntryIdx = head.entries.length - 1;
    const lastEntry = head.entries[lastEntryIdx]!;
    if (lastEntry.kind === "thinking" && freshLiveIds.has(lastEntry.id)) {
      const liveInProgress = Boolean(isWorking || lastEntry.streaming);
      if (!liveInProgress) return invertedRows;
      const nextEntries = head.entries.slice();
      nextEntries[lastEntryIdx] = {
        ...lastEntry,
        freshLive: true,
        streamKey: scopeKey ? `${scopeKey}:${lastEntry.id}` : lastEntry.id,
      };
      const next = invertedRows.slice();
      next[tailIdx] = { ...head, entries: nextEntries };
      return next;
    }
  }
  return invertedRows;
}

/**
 * Resolves unread count & migrates `anchorId` when a standalone `tool` row (`t1`)
 * is folded into a `tools` group (`g-t1` or containing item `t1`) (CLI-P2-04).
 */
export function resolveUnreadAnchor(
  invertedRows: readonly Row[],
  anchorId: string | null,
): { unread: number; resolvedAnchorId: string | null } {
  if (!anchorId) return { unread: 0, resolvedAnchorId: null };
  const exactIdx = invertedRows.findIndex((r) => r.id === anchorId);
  if (exactIdx >= 0) return { unread: exactIdx, resolvedAnchorId: anchorId };
  const foldedGroupId = `g-${anchorId}`;
  const groupIdx = invertedRows.findIndex(
    (r) =>
      r.type === "tools" &&
      (r.id === foldedGroupId ||
        r.items.some((t) => t.id === anchorId) ||
        Boolean(r.entries?.some((e) => (e.kind === "tool" ? e.item.id === anchorId : e.id === anchorId)))),
  );
  if (groupIdx >= 0) {
    return { unread: groupIdx, resolvedAnchorId: invertedRows[groupIdx]!.id };
  }
  return { unread: 0, resolvedAnchorId: anchorId };
}

/**
 * Reconciles `ShellChatView` pending sends against terminal turns starting ONLY
 * from each send's baseline turn count (CLI-P1-02: re-running `ls`/`pwd` never
 * false-matches earlier completed turns).
 */
export function reconcileShellPendingSends(
  sends: readonly PendingSend[],
  turns: readonly Pick<ShellChatTurn, "id" | "command" | "outputLines" | "hasNextPrompt">[],
  baselineTurnCounts: Map<string, number>,
): { matchedIds: string[]; dropIds: string[]; unmatched: PendingSend[] } {
  if (!sends.length) return { matchedIds: [], dropIds: [], unmatched: [] };
  const matchedIds: string[] = [];
  const dropIds: string[] = [];
  const unmatched: PendingSend[] = [];
  const claimedTurnIndices = new Set<number>();

  for (const s of sends) {
    const startIdx = baselineTurnCounts.get(s.id) ?? 0;
    let foundIdx = -1;
    for (let i = startIdx; i < turns.length; i += 1) {
      if (claimedTurnIndices.has(i)) continue;
      if (shellTurnMatchesCommand(turns[i]! as ShellChatTurn, s.text)) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx >= 0) {
      claimedTurnIndices.add(foundIdx);
      matchedIds.push(s.id);
      const turn = turns[foundIdx]!;
      if (turn.hasNextPrompt || turn.outputLines.length > 0) {
        dropIds.push(s.id);
      }
    } else {
      unmatched.push(s);
    }
  }
  return { matchedIds, dropIds, unmatched };
}

export type MobileToolCategory = "read" | "edit" | "run" | "search" | "web" | "agent" | "other";

const MOBILE_TOOL_CATEGORY_MAP = new Map<string, MobileToolCategory>([
  ["read", "read"], ["readfile", "read"], ["read_file", "read"], ["read_files", "read"],
  ["view_file", "read"], ["view_file_outline", "read"], ["view_code_item", "read"],
  ["list_dir", "read"], ["list_files", "read"], ["ls", "read"], ["find_by_name", "read"],
  ["files.read", "read"], ["files.list", "read"], ["cat", "read"], ["get_skill", "read"], ["get_skill_file", "read"],
  ["edit", "edit"], ["edit_file", "edit"], ["edit_files", "edit"], ["write", "edit"],
  ["writefile", "edit"], ["write_file", "edit"], ["multiedit", "edit"], ["multi_edit", "edit"],
  ["apply_patch", "edit"], ["apply_diff", "edit"], ["patch_file", "edit"],
  ["replace_file_content", "edit"], ["multi_replace_file_content", "edit"],
  ["create_file", "edit"], ["notebook_edit", "edit"],
  ["bash", "run"], ["ops_bash", "run"], ["shell", "run"], ["shell_command", "run"],
  ["run_shell", "run"], ["exec", "run"], ["exec_command", "run"], ["execute_command", "run"],
  ["run_command", "run"], ["command", "run"], ["command_status", "run"],
  ["send_command_input", "run"], ["terminal", "run"], ["python_repl", "run"], ["eval", "run"],
  ["task_output", "run"], ["taskoutput", "run"], ["job_output", "run"],
  ["grep", "search"], ["grep_files", "search"], ["glob", "search"], ["glob_files", "search"],
  ["search", "search"], ["search_files", "search"], ["search_tools", "search"],
  ["codebase_search", "search"], ["grep_search", "search"], ["ripgrep", "search"], ["rg", "search"],
  ["find", "search"], ["find_files", "search"],
  ["webfetch", "web"], ["web_fetch", "web"], ["websearch", "web"], ["web_search", "web"],
  ["search_web", "web"], ["read_url_content", "web"], ["fetch", "web"],
  ["mcp_browser", "web"], ["browser_use", "web"], ["open_url", "web"],
  ["task", "agent"], ["agent", "agent"], ["invoke_subagent", "agent"], ["send_message", "agent"],
  ["spawn_agent", "agent"], ["subagent", "agent"], ["taskcreate", "agent"], ["task_create", "agent"],
  ["taskupdate", "agent"], ["task_update", "agent"], ["taskget", "agent"], ["task_get", "agent"],
  ["tasklist", "agent"], ["task_list", "agent"], ["taskstop", "agent"], ["task_stop", "agent"],
  ["todowrite", "agent"], ["todo_write", "agent"], ["todo", "agent"], ["update_steps", "agent"],
  ["manage_task", "agent"], ["workflow", "agent"],
  ["team_task_list", "agent"], ["team_task_update", "agent"], ["team_task_get", "agent"],
]);

/** O(1) tool category lookup matching Desktop `toolCategory`. */
export function toolCategory(name: string | undefined | null): MobileToolCategory {
  if (typeof name !== "string" || !name) return "other";
  return MOBILE_TOOL_CATEGORY_MAP.get(name.trim().toLowerCase()) ?? "other";
}

export function summarizeMobileCategoryCounts(items: readonly Extract<Row, { type: "tool" }>[]): string {
  let read = 0;
  let edit = 0;
  let run = 0;
  let search = 0;
  let web = 0;
  let agent = 0;
  let other = 0;
  for (let i = 0; i < items.length; i += 1) {
    switch (toolCategory(items[i]!.call.name)) {
      case "read": read += 1; break;
      case "edit": edit += 1; break;
      case "run": run += 1; break;
      case "search": search += 1; break;
      case "web": web += 1; break;
      case "agent": agent += 1; break;
      default: other += 1; break;
    }
  }
  const parts: string[] = [];
  if (read) parts.push(`读取 ${read} 项`);
  if (search) parts.push(`搜索 ${search} 次`);
  if (run) parts.push(`运行 ${run} 条命令`);
  if (edit) parts.push(`修改 ${edit} 处`);
  if (web) parts.push(`联网 ${web} 次`);
  if (agent) parts.push(`${agent} 个子任务`);
  if (other && parts.length === 0) parts.push(`${other} 个工具`);
  return parts.join(" · ");
}

const MOBILE_FILE_INPUT_KEYS = ["file_path", "path", "Path", "TargetFile", "AbsolutePath", "file", "SearchPath", "SearchDirectory"] as const;
const MOBILE_PARTIAL_FILE_KEY_RE = /"(?:file_path|path|Path|TargetFile|AbsolutePath|file|SearchPath|SearchDirectory)"\s*:\s*"((?:\\.|[^"])*)/i;
function cleanMobilePathStr(raw: string): string {
  return raw.trim().replace(/^[<("'`]+|[>)"'`]+$/g, "").replace(/[\\/]+$/, "");
}
export function toolInputFilePath(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") {
    const t = input.trim();
    if (!t) return null;
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return toolInputFilePath(parsed);
      } catch {
        const m = MOBILE_PARTIAL_FILE_KEY_RE.exec(t);
        if (m?.[1]) return cleanMobilePathStr(cleanStepOneLine(m[1]).replace(/^["']+|["']+$/g, "")) || null;
      }
    }
    return null;
  }
  if (typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  for (const k of MOBILE_FILE_INPUT_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) {
      const clean = cleanMobilePathStr(v);
      if (clean) return clean;
    }
  }
  return null;
}
export interface MobileEditDiffLine { kind: "del" | "add"; text: string; }
export interface MobileParsedTodoEntry { text: string; done: boolean; active: boolean; }
function parseMobileToolInputObject(input: unknown): Record<string, unknown> | null {
  let cur: unknown = input;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "{" && t[0] !== '"')) return null;
    try { cur = JSON.parse(t) as unknown; } catch { return null; }
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : null;
}
function parseMobileToolInputArray(val: unknown): unknown[] | null {
  let cur: unknown = val;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "[" && t[0] !== '"')) return null;
    try { cur = JSON.parse(t) as unknown; } catch { return null; }
  }
  return Array.isArray(cur) ? cur : null;
}

/** Extracts compact inline red/green diff preview lines for edit tool calls (PC parity). */
export function extractMobileInlineEditDiff(call: Pick<ToolCall, "name" | "input">): MobileEditDiffLine[] {
  const n = call.name.trim().toLowerCase();
  if (!/^(edit|edit_file|multiedit|replace_file_content|multi_replace_file_content)$/.test(n)) return [];
  const inp = parseMobileToolInputObject(call.input);
  if (!inp) return [];
  const out: MobileEditDiffLine[] = [];
  const pushPair = (oldStr: unknown, newStr: unknown) => {
    if (typeof oldStr === "string" && oldStr) {
      for (const line of oldStr.split("\n").slice(0, 6)) {
        out.push({ kind: "del", text: line });
      }
    }
    if (typeof newStr === "string" && newStr) {
      for (const line of newStr.split("\n").slice(0, 6)) {
        out.push({ kind: "add", text: line });
      }
    }
  };
  const editsArr = parseMobileToolInputArray(inp.edits);
  const chunksArr = parseMobileToolInputArray(inp.ReplacementChunks);
  if (typeof inp.old_string === "string" || typeof inp.new_string === "string") {
    pushPair(inp.old_string, inp.new_string);
  } else if (typeof inp.TargetContent === "string" || typeof inp.ReplacementContent === "string") {
    pushPair(inp.TargetContent, inp.ReplacementContent);
  } else if (editsArr) {
    for (const chunk of editsArr.slice(0, 2)) {
      const rec = parseMobileToolInputObject(chunk);
      if (rec) pushPair(rec.old_string, rec.new_string);
    }
  } else if (chunksArr) {
    for (const chunk of chunksArr.slice(0, 2)) {
      const rec = parseMobileToolInputObject(chunk);
      if (rec) pushPair(rec.TargetContent, rec.ReplacementContent);
    }
  }
  return out.slice(0, 10);
}

/** Extracts TodoWrite/update_steps/update_plan/OMP todo checklist entries from a tool call input (PC parity). */
export function extractMobileTodoEntries(input: unknown): MobileParsedTodoEntry[] {
  const inp = parseMobileToolInputObject(input);
  if (!inp) return [];
  const rawOp = typeof inp.op === "string" ? inp.op.trim().toLowerCase() : "";
  const op = /([a-z_]+)$/.exec(rawOp)?.[1] ?? rawOp;
  const out: MobileParsedTodoEntry[] = [];
  const pushEntry = (raw: unknown) => {
    if (typeof raw === "string") {
      const text = raw.trim();
      if (!text) return;
      out.push({
        text,
        done: op === "done" || op === "complete" || op === "completed",
        active: op === "start" || op === "in_progress",
      });
      return;
    }
    const rec = parseMobileToolInputObject(raw);
    if (!rec) return;
    if (Array.isArray(rec.items)) {
      for (const child of rec.items) pushEntry(child);
      return;
    }
    if (Array.isArray(rec.tasks)) {
      for (const child of rec.tasks) pushEntry(child);
      return;
    }
    const text = String(rec.content ?? rec.subject ?? rec.step ?? rec.description ?? rec.task ?? rec.title ?? "").trim();
    if (!text) return;
    const status = String(rec.status ?? "").toLowerCase();
    out.push({
      text,
      done: status === "completed" || status === "done" || rec.completed === true || rec.done === true,
      active: status === "in_progress" || status === "active",
    });
  };

  for (const candidate of [inp.todos, inp.steps, inp.plan, inp.items, inp.tasks, inp.list, inp.phases]) {
    const todos = parseMobileToolInputArray(candidate);
    if (todos && todos.length > 0) {
      for (const raw of todos) pushEntry(raw);
      return out;
    }
  }
  if (Array.isArray(inp.task) && inp.task.length > 0) {
    for (const raw of inp.task) pushEntry(raw);
    return out;
  }
  const single = typeof inp.task === "string" ? inp.task.trim() : typeof inp.item === "string" ? inp.item.trim() : "";
  if (single) {
    out.push({
      text: single,
      done: op === "done" || op === "complete" || op === "completed",
      active: op === "start" || op === "in_progress",
    });
  }
  return out;
}

/** Pretty-print JSON strings/values; leaves anything else as is. */
export function prettyMaybeJson(v: unknown): string {
  if (v == null) return "";
  if (typeof v !== "string") {
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return String(v);
    }
  }
  const t = v.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return v;
}

export const MOBILE_PARTIAL_JSON_KEY_RE =
  /"(?:CommandLine|command|cmd|script|Path|file_path|TargetFile|DirectoryPath|path|Pattern|pattern|Query|query|Url|url|toolSummary|description|Summary|Prompt|prompt|Recipient|message|text|content|body)"\s*:\s*"((?:\\.|[^"])*)/i;

function cleanStepOneLine(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\").replace(/\s+/g, " ").trim();
}

const TOOL_SUMMARY_KEYS = ["CommandLine", "command", "cmd", "script", "Path", "file_path", "TargetFile", "DirectoryPath", "path", "Pattern", "pattern", "Query", "query", "Url", "url", "toolSummary", "description", "Summary", "Prompt", "prompt", "Recipient", "message", "text", "content", "body"] as const;
/** One-line human summary of a tool input (also unwraps JSON string payloads and streaming partials). */
export function toolSummary(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") {
    const t = input.trim();
    if (!t) return "";
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return toolSummary(parsed);
      } catch {
        const m = MOBILE_PARTIAL_JSON_KEY_RE.exec(t);
        if (m?.[1]) {
          const s = cleanStepOneLine(m[1]).replace(/^["']+/, "");
          return s.length > 120 ? `${s.slice(0, 117)}…` : s;
        }
      }
    }
    const clean = cleanStepOneLine(t);
    return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
  }
  if (typeof input !== "object") return String(input);
  const o = input as Record<string, unknown>;
  if ("questions" in o || ("question" in o && ("options" in o || "choices" in o))) return summarizeAskQuestionInput(o, 110);
  for (const k of TOOL_SUMMARY_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) {
      const clean = cleanStepOneLine(v);
      return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
    }
  }
  const s = JSON.stringify(o);
  return s === "{}" ? "" : s.length > 140 ? `${s.slice(0, 137)}…` : s;
}
