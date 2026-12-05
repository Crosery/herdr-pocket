/**
 * Pure, React-Native-free mobile chat folding, event merging, chronological command interleaving,
 * unread anchor tracking, and shell reconciliation helpers.
 *
 * Kept pure so both `apps/mobile/src/components/chat.tsx` and hermetic Node tests/benchmarks
 * execute the exact same production algorithms.
 */
import {
  compareConvEvents,
  formatModelSwitchSummary,
  isAskQuestionResultOutput,
  isCommandErrorOutput,
  isDismissedCommandOutput,
  isQuestionToolName,
  parseAskQuestionInput,
  parseLocalCommandOutputTag,
  parseModelSwitchEvent,
  parseSlashCommandTag,
  summarizeAskQuestionInput,
  type ChatDisplayMode,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import type { CapturedMobileCommand, Followed } from "./outbox";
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
  | { type: "user"; id: string; text: string; ts: number; injected?: string; pictures?: string[] }
  | { type: "assistant"; id: string; text: string; ts: number; partial?: boolean; streaming?: boolean; liveTail?: boolean; freshLive?: boolean; streamKey?: string }
  | { type: "thinking"; id: string; text: string; ts?: number; defaultOpen?: boolean; streaming?: boolean; freshLive?: boolean; streamKey?: string }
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
      ts?: number;
    }
  /** Sent from this phone, not yet echoed by the session. */
  | { type: "pending"; id: string; text: string; ts: number; pictures?: string[]; send: PendingSend; agentKey: string }
  | { type: "terminal_queued"; id: string; text: string }
  | { type: "turn_end"; id: string; ts: number }
  | { type: "model_switch"; id: string; ts: number; label: string; model?: string; thinking?: string }
  | {
      type: "command_result";
      id: string;
      command: string;
      text: string;
      isError: boolean;
      panelState?: "none" | "closed" | "interactive_open";
      ts: number;
      captureId?: string;
    }
  | { type: "compact_notice"; id: string; summary: string; ts: number }
  | { type: "session_cleared"; id: string; label: string; ts: number }
  | { type: "system"; id: string; text: string; summary: string; ts?: number };

export const KEEP_EVENTS = 4000;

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

const MODEL_SWITCH_COALESCE_MS = 15_000;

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

/**
 * Infers a conservative fallback context window limit when upstream reporting leaves
 * `context_limit` unset/null. Matches explicit model families BEFORE harness defaults
 * so third-party models running under Claude Code (e.g. `deepseek-chat`, `deepseek-v4.1-flash`)
 * never get overridden by Claude's 200K fallback.
 */
export function inferMobileFallbackContextLimit(model?: string, harness?: string, contextTokens = 0): number {
  const m = (model ?? "").trim().toLowerCase();
  const h = (harness ?? "").trim().toLowerCase();
  if (m.includes("gemini")) {
    return contextTokens > 1_048_576 ? 2_097_152 : 1_048_576;
  }
  if (/deepseek-v4/.test(m)) {
    return 1_048_576;
  }
  if (/\b(?:1m|1000k)\b/.test(m) || /claude[- ]?(?:opus|sonnet)[- ]?(?:4[.-]6|5)/.test(m)) {
    return 1_000_000;
  }
  if (m.includes("claude")) {
    return contextTokens > 200_000 ? 1_000_000 : 200_000;
  }
  if (/(?:gpt-5|gpt-6|codex)/.test(m)) {
    return contextTokens > 272_000 ? 1_000_000 : 272_000;
  }
  if (/minimax-m3/.test(m)) {
    return 1_000_000;
  }
  if (m.includes("minimax")) {
    return contextTokens > 204_800 ? 1_000_000 : 204_800;
  }
  if (m.includes("deepseek")) {
    return contextTokens > 131_072 ? 1_048_576 : 131_072;
  }
  if (m.includes("mimo")) {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (m.includes("kimi") || m.includes("qwen3")) {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (m.includes("grok")) {
    return contextTokens > 256_000 ? 1_000_000 : 256_000;
  }

  if (h === "antigravity" || h === "gemini" || h === "gemini-cli") {
    return contextTokens > 1_048_576 ? 2_097_152 : 1_048_576;
  }
  if (h === "claude" || h === "claude-code") {
    return contextTokens > 200_000 ? 1_000_000 : 200_000;
  }
  if (h === "codex") {
    return contextTokens > 272_000 ? 1_000_000 : 272_000;
  }
  if (h === "minimax" || h === "mcode" || h === "minimax-code") {
    return contextTokens > 204_800 ? 1_000_000 : 204_800;
  }
  if (h === "dsh") {
    return contextTokens > 131_072 ? 1_048_576 : 131_072;
  }
  if (h === "mimocode" || h === "mimo") {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (h === "kimi" || h === "kimi-code" || h === "qwen" || h === "qoder") {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (h === "grok") {
    return contextTokens > 256_000 ? 1_000_000 : 256_000;
  }
  return 0;
}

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

export function foldEventsWithStats(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): FoldEventsStats {
  const matchAskResult = opts?.isAskResult ?? isAskQuestionResultOutput;
  const rows: Row[] = [];
  const openToolIdxByCallId = new Map<string, number[]>();
  const lastCompletedToolIdxByCallId = new Map<string, number>();
  const openToolIndices: number[] = [];
  let openQuestionCount = 0;
  let fallbackScans = 0;
  let fallbackSteps = 0;
  const defaultOpen = mode === "expanded";
  let pendingCommandLabel: { name: string; ts: number } | null = null;
  let activeStreamingRowIdx = -1;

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
    let q = openToolIdxByCallId.get(callId);
    if (!q) {
      q = [];
      openToolIdxByCallId.set(callId, q);
    }
    q.push(idx);
  };

  const shiftOpenToolIdx = (callId: string): number | undefined => {
    const q = openToolIdxByCallId.get(callId);
    if (!q || q.length === 0) return undefined;
    const idx = q.length === 1 ? q.pop()! : q.shift()!;
    if (q.length === 0) openToolIdxByCallId.delete(callId);
    return idx;
  };

  const removeOpenToolIdx = (callId: string, rowIdx: number) => {
    const q = openToolIdxByCallId.get(callId);
    if (!q) return;
    const pos = q.indexOf(rowIdx);
    if (pos >= 0) {
      q.splice(pos, 1);
      if (q.length === 0) openToolIdxByCallId.delete(callId);
    }
  };

  const finalizeOpenTools = () => {
    if (openToolIndices.length === 0) return;
    for (let k = 0; k < openToolIndices.length; k += 1) {
      const r = rows[openToolIndices[k]!];
      if (r?.type === "tool" && !r.result && !r.orphaned) {
        r.orphaned = true;
        if (isQuestionToolName(r.call.name)) {
          openQuestionCount = Math.max(0, openQuestionCount - 1);
        }
      }
    }
    openToolIndices.length = 0;
    openToolIdxByCallId.clear();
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
          rows.push({ type: "user", id: e.id, text: e.text, ts: e.ts, injected: e.injected?.trim() || undefined });
        }
        break;
      }
      case "assistant_message": {
        if (!e.text.trim()) break;
        const { thoughts, answer, unclosedThinking } = splitMobileInlineThinkingInternal(e.text, { partial: e.partial });
        if (thoughts.length === 0 && !answer.trim()) break;
        clearPriorStreaming();
        finalizeOpenTools();
        for (let tIdx = 0; tIdx < thoughts.length; tIdx += 1) {
          const isStreamingThought = Boolean(e.partial && unclosedThinking && tIdx === thoughts.length - 1);
          rows.push({
            type: "thinking",
            id: `${e.id}:think:${tIdx}`,
            text: thoughts[tIdx]!,
            ...(typeof e.ts === "number" && e.ts > 0 ? { ts: e.ts } : {}),
            ...(defaultOpen ? { defaultOpen: true } : {}),
            ...(isStreamingThought ? { streaming: true } : {}),
          });
          if (isStreamingThought) activeStreamingRowIdx = rows.length - 1;
        }
        if (answer.trim()) {
          pendingCommandLabel = null;
          rows.push({
            type: "assistant",
            id: e.id,
            text: answer,
            ts: e.ts,
            ...(e.partial !== undefined ? { partial: e.partial } : {}),
            ...(e.partial ? { streaming: true } : {}),
          });
          if (e.partial) activeStreamingRowIdx = rows.length - 1;
        }
        break;
      }
      case "reasoning":
        if (e.text.trim()) {
          clearPriorStreaming();
          finalizeOpenTools();
          rows.push({
            type: "thinking",
            id: e.id,
            text: e.text,
            ...(typeof e.ts === "number" && e.ts > 0 ? { ts: e.ts } : {}),
            ...(defaultOpen ? { defaultOpen: true } : {}),
            ...(e.partial ? { streaming: true } : {}),
          });
          if (e.partial) activeStreamingRowIdx = rows.length - 1;
        }
        break;
      case "tool_call": {
        clearPriorStreaming();
        const rowIdx = rows.length;
        pushOpenToolIdx(e.call_id, rowIdx);
        openToolIndices.push(rowIdx);
        if (isQuestionToolName(e.name)) openQuestionCount += 1;
        rows.push({ type: "tool", id: e.id, call: e });
        break;
      }
      case "tool_result": {
        clearPriorStreaming();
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
              let q = openToolIdxByCallId.get(e.call_id);
              if (!q) {
                q = [];
                openToolIdxByCallId.set(e.call_id, q);
              }
              q.unshift(matchedIdx);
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
        }
        break;
      }
      case "turn_end":
        clearPriorStreaming();
        finalizeOpenTools();
        pendingCommandLabel = null;
        if (rows.length && rows[rows.length - 1]?.type !== "turn_end") {
          rows.push({ type: "turn_end", id: e.id, ts: e.ts });
        }
        break;
      case "system": {
        const parsedOut = parseLocalCommandOutputTag(e.text);
        const cleanBody = (parsedOut?.body ?? e.text).trim();
        if (!cleanBody || isDismissedCommandOutput(cleanBody)) break;
        const subLower = e.subtype?.trim().toLowerCase();
        if (subLower === "compact" || subLower === "checkpoint" || subLower === "compact_boundary") {
          clearPriorStreaming();
          finalizeOpenTools();
          rows.push({ type: "compact_notice", id: e.id, summary: e.summary?.trim() || "上下文已压缩", ts: e.ts });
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
          rows.push({
            type: "command_result",
            id: e.id,
            command,
            text: cleanBody,
            isError,
            ts: e.ts,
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
          rows.push({ type: "system", id: e.id, text: e.text, summary: e.summary?.trim() || systemSummary(e.text), ts: e.ts });
        }
        break;
      }
      default:
        break; // usage, turn_start: not shown
    }
  }
  return {
    rows: groupTools(rows, mode),
    fallbackScans,
    fallbackSteps,
  };
}

export function foldEvents(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): Row[] {
  return foldEventsWithStats(events, mode, opts).rows;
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
function groupTools(rows: Row[], mode: ChatDisplayMode): Row[] {
  const out: Row[] = [];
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
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const item = pending[i]!;
      const t = item.type === "tool" ? (item.result?.ts ?? item.call.ts) : item.type === "system" ? item.ts : undefined;
      if (typeof t === "number" && t > 0) {
        groupTs = t;
        break;
      }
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
      });
    }
    pending = [];
  };
  for (const r of rows) {
    if (r.type === "tool" || (mode !== "expanded" && r.type === "system") || (mode === "compact" && r.type === "thinking")) {
      pending.push(r);
    } else {
      flush();
      out.push(r);
    }
  }
  flush();
  return out;
}

function sameConvEventQuick(a: ConvEvent, b: ConvEvent): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.kind !== b.kind || a.ts !== b.ts || a.pos !== b.pos || a.partial !== b.partial || a.truncated !== b.truncated) {
    return false;
  }
  if ("text" in a && "text" in b && a.text !== b.text) return false;
  if ("output" in a && "output" in b && a.output !== b.output) return false;
  if ("summary" in a && "summary" in b && a.summary !== b.summary) return false;
  if ("input" in a && "input" in b && a.input !== b.input) return false;
  return true;
}

function sameOrderKey(a: ConvEvent, b: ConvEvent): boolean {
  if (a.pos !== b.pos || a.kind !== b.kind) return false;
  if (!a.pos && a.ts !== b.ts) return false;
  return true;
}

/**
 * Union by id (newer copy wins), in conversation order.
 * Fast-paths streaming tail updates and chronological appends (<= 16 incoming events)
 * in O(1)/O(tail) without allocating a Map or running O(N log N) sort.
 */
export function mergeEvents(old: ConvEvent[], add: ConvEvent[]): ConvEvent[] {
  if (add.length === 0) return old;
  if (old.length === 0) {
    if (add.length === 1) return [add[0]!];
    const byId = new Map<string, ConvEvent>();
    for (const e of add) byId.set(e.id, e);
    return [...byId.values()].sort(compareConvEvents).slice(-KEEP_EVENTS);
  }

  if (add.length <= 16) {
    let cur = old;
    let cloned = false;
    let fastOk = true;
    for (let i = 0; i < add.length; i += 1) {
      const e = add[i]!;
      const len = cur.length;
      const tailStart = len > 32 ? len - 32 : 0;
      let hitIdx = -1;
      for (let j = len - 1; j >= tailStart; j -= 1) {
        if (cur[j]!.id === e.id) {
          hitIdx = j;
          break;
        }
      }
      if (hitIdx >= 0) {
        const prevItem = cur[hitIdx]!;
        if (sameConvEventQuick(prevItem, e)) continue;
        if (!sameOrderKey(prevItem, e)) {
          fastOk = false;
          break;
        }
        if (!cloned) {
          cur = cur.slice();
          cloned = true;
        }
        cur[hitIdx] = e;
        continue;
      }
      if (compareConvEvents(cur[len - 1]!, e) < 0) {
        // Ensure e.id does not also exist earlier in `cur` before tailStart (zero-alloc scan).
        let earlierCollision = false;
        for (let k = 0; k < tailStart; k += 1) {
          if (cur[k]!.id === e.id) {
            earlierCollision = true;
            break;
          }
        }
        if (earlierCollision) {
          fastOk = false;
          break;
        }
        if (!cloned) {
          cur = cur.slice();
          cloned = true;
        }
        cur.push(e);
        continue;
      }
      fastOk = false;
      break;
    }
    if (fastOk) {
      if (!cloned) return old;
      return cur.length > KEEP_EVENTS ? cur.slice(-KEEP_EVENTS) : cur;
    }
  }

  const byId = new Map(old.map((e) => [e.id, e]));
  for (const e of add) byId.set(e.id, e);
  return [...byId.values()].sort(compareConvEvents).slice(-KEEP_EVENTS);
}

/** Short-circuits to exact `liveEvents` reference when `older` is empty (M1). */
export function combineOlderAndLiveEvents(older: ConvEvent[], liveEvents: ConvEvent[]): ConvEvent[] {
  if (older.length === 0) return liveEvents;
  const seen = new Set<string>();
  for (let i = 0; i < liveEvents.length; i += 1) {
    seen.add(liveEvents[i]!.id);
  }
  const dedupOlder: ConvEvent[] = [];
  for (let i = 0; i < older.length; i += 1) {
    const e = older[i]!;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    dedupOlder.push(e);
  }
  return dedupOlder.length === 0 ? liveEvents : [...dedupOlder, ...liveEvents];
}

/** Deduplicates overlapping/retried older pagination batches before prepending (CLI-P1-07). */
export function prependOlderEvents(prevOlder: ConvEvent[], incoming: ConvEvent[]): ConvEvent[] {
  if (incoming.length === 0) return prevOlder;
  const seen = new Set<string>();
  const out: ConvEvent[] = [];
  for (let i = 0; i < incoming.length; i += 1) {
    const e = incoming[i]!;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  for (let i = 0; i < prevOlder.length; i += 1) {
    const e = prevOlder[i]!;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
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
}): Row[] {
  const { folded, sends, agentKey, capturedCommands, terminalQueuedItems, clearedNotice } = args;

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
      return x ? { ...r, id: x.id, pictures: x.pictures } : r;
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

  for (const x of sends.shown) {
    interleaved.push({
      type: "pending",
      id: x.id,
      text: x.text,
      ts: x.ts,
      pictures: x.pictures,
      send: x,
      agentKey,
    });
  }

  if (terminalQueuedItems?.length) {
    for (let idx = 0; idx < terminalQueuedItems.length; idx += 1) {
      const text = terminalQueuedItems[idx]!;
      interleaved.push({ type: "terminal_queued", id: `term-q-${idx}-${text.slice(0, 24)}`, text });
    }
  }

  return interleaved.reverse();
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
  /"(?:CommandLine|command|cmd|script|Path|file_path|TargetFile|DirectoryPath|path|Pattern|pattern|Query|query|Url|url|toolSummary|description|Summary|Prompt|prompt|Recipient)"\s*:\s*"((?:\\.|[^"])*)/i;

function cleanStepOneLine(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\").replace(/\s+/g, " ").trim();
}

/** One-line human summary of a tool input (also unwraps JSON string payloads and streaming partials). */
export function toolSummary(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") {
    const t = input.trim();
    if (!t) return "";
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return toolSummary(parsed);
        }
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
  if ("questions" in o || ("question" in o && ("options" in o || "choices" in o))) {
    return summarizeAskQuestionInput(o, 110);
  }
  for (const k of [
    "CommandLine",
    "command",
    "cmd",
    "script",
    "Path",
    "file_path",
    "TargetFile",
    "DirectoryPath",
    "path",
    "Pattern",
    "pattern",
    "Query",
    "query",
    "Url",
    "url",
    "toolSummary",
    "description",
    "Summary",
    "Prompt",
    "prompt",
    "Recipient",
  ]) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) {
      const clean = cleanStepOneLine(v);
      return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
    }
  }
  const s = JSON.stringify(o);
  return s === "{}" ? "" : s.length > 140 ? `${s.slice(0, 137)}…` : s;
}
