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
  | { kind: "thinking"; id: string; text: string }
  | { kind: "note"; id: string; summary: string; text: string };

export type Row =
  | { type: "user"; id: string; text: string; ts: number; injected?: string; pictures?: string[] }
  | { type: "assistant"; id: string; text: string; ts: number }
  | { type: "thinking"; id: string; text: string; defaultOpen?: boolean }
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

export function foldEventsWithStats(
  events: readonly ConvEvent[],
  mode: ChatDisplayMode = "standard",
  opts?: FoldEventsOptions,
): FoldEventsStats {
  const matchAskResult = opts?.isAskResult ?? isAskQuestionResultOutput;
  const rows: Row[] = [];
  const toolIndex = new Map<string, number>();
  const openToolIndices: number[] = [];
  let openQuestionCount = 0;
  let fallbackScans = 0;
  let fallbackSteps = 0;
  const defaultOpen = mode === "expanded";
  let pendingCommandLabel: { name: string; ts: number } | null = null;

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
          finalizeOpenTools();
          pendingCommandLabel = null;
          rows.push({ type: "user", id: e.id, text: e.text, ts: e.ts, injected: e.injected?.trim() || undefined });
        }
        break;
      }
      case "assistant_message":
        if (e.text.trim()) {
          finalizeOpenTools();
          pendingCommandLabel = null;
          rows.push({ type: "assistant", id: e.id, text: e.text, ts: e.ts });
        }
        break;
      case "reasoning":
        if (e.text.trim()) {
          finalizeOpenTools();
          rows.push({ type: "thinking", id: e.id, text: e.text, ...(defaultOpen ? { defaultOpen: true } : {}) });
        }
        break;
      case "tool_call": {
        const rowIdx = rows.length;
        toolIndex.set(e.call_id, rowIdx);
        openToolIndices.push(rowIdx);
        if (isQuestionToolName(e.name)) openQuestionCount += 1;
        rows.push({ type: "tool", id: e.id, call: e });
        break;
      }
      case "tool_result": {
        const iIdx = toolIndex.get(e.call_id);
        let row = iIdx == null ? undefined : rows[iIdx];
        const matchedOpenById = Boolean(row && row.type === "tool" && !row.result);
        if (!matchedOpenById) {
          // Only scan backward for drifted ask_question results when unmatched AND an open question call exists (M1: O(N^2) -> O(N)).
          if (openQuestionCount > 0) {
            let recovered: Extract<Row, { type: "tool" }> | undefined;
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
                  break;
                }
              }
            }
            if (recovered) row = recovered;
          }
        }
        if (row && row.type === "tool") {
          if (!row.result && !row.orphaned && isQuestionToolName(row.call.name)) {
            openQuestionCount = Math.max(0, openQuestionCount - 1);
          }
          row.result = e;
          row.orphaned = false;
        }
        break;
      }
      case "turn_end":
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
          finalizeOpenTools();
          rows.push({ type: "compact_notice", id: e.id, summary: e.summary?.trim() || "上下文已压缩", ts: e.ts });
          break;
        }
        if (e.subtype === "command_output" || e.subtype === "command_error" || parsedOut) {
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
          ? { kind: "thinking", id: r.id, text: r.text }
          : { kind: "note", id: r.id, summary: r.summary, text: r.text },
    );
    const latestThought = thoughts.length ? thoughts[thoughts.length - 1] : undefined;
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
