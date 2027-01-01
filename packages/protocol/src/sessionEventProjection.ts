import { compareConvEvents } from "./eventOrder.ts";
import type { ConvEvent } from "./eventOrder.ts";
import {
  extractAskQuestionAnswers,
  isAskQuestionResultOutput,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  parseAskQuestionInput,
  summarizeAskQuestionAnswer,
  summarizeAskQuestionInput,
  type ParsedAskAnswerItem,
  type ParsedQuestionItem,
} from "./askQuestion.ts";
import {
  classifySessionToolKind,
  clipProjectedText,
  extractUserVisibleMessagePayload,
  isAsyncUserVisibleMessageToolName,
  isUserVisibleMessageToolName,
  parseStatusUpdatePayload,
  parseUserVisibleToolResult,
  splitToolNamespace,
  stripPrivateReasoningBlocks,
  type ProjectedStatusStep,
  type UserVisibleMessageChannel,
  type UserVisibleMessageDeliveryState,
} from "./sessionEventToolExtractors.ts";

export * from "./sessionEventToolExtractors.ts";

export interface ProjectedUserMessageItem {
  kind: "user_message";
  id: string;
  sourceEventId: string;
  text: string;
  ts: number;
  pos?: string;
}

export interface ProjectedUserVisibleMessageItem {
  kind: "user_visible_message";
  /** Stable deterministic id: `e.id` for native assistant messages, `call:<callId>` for tool calls. */
  id: string;
  sourceEventId: string;
  resultEventId?: string;
  source: "assistant_message" | "tool_call";
  channel: UserVisibleMessageChannel;
  toolName?: string;
  callId?: string;
  text: string;
  title?: string;
  deliveryState: UserVisibleMessageDeliveryState;
  /** True only when delivered or positively accepted (`delivered` / `accepted`). */
  confirmed: boolean;
  deliveryReason?: string;
  isRetry?: boolean;
  retryOfCallId?: string;
  receiptSuppressed?: boolean;
  model?: string;
  partial?: boolean;
  ts: number;
  pos?: string;
}

export interface ProjectedInteractiveQuestionItem {
  kind: "interactive_question";
  id: string;
  sourceEventId: string;
  resultEventId?: string;
  toolName: string;
  callId: string;
  isAsync: boolean;
  questions: ParsedQuestionItem[];
  prompt: string;
  multiSelect: boolean;
  answered: boolean;
  answeredBy?: "tool_result" | "user_message" | "cancelled";
  answers: ParsedAskAnswerItem[];
  answerSummary?: string;
  pending: boolean;
  ts: number;
  pos?: string;
}

export interface ProjectedStatusUpdateItem {
  kind: "status_update";
  id: string;
  sourceEventId: string;
  resultEventId?: string;
  toolName: string;
  callId: string;
  summary: string;
  detail?: string;
  steps: ProjectedStatusStep[];
  completedCount: number;
  totalCount: number;
  running: boolean;
  isError: boolean;
  ts: number;
  pos?: string;
}

export interface ProjectedToolActivityItem {
  kind: "tool_activity";
  id: string;
  sourceEventId: string;
  resultEventId?: string;
  toolName: string;
  callId: string;
  input: unknown;
  output?: string;
  running: boolean;
  isError: boolean;
  ts: number;
  pos?: string;
}

/** Authoritative discriminated union for cross-client session timeline projection. Private reasoning is excluded. */
export type ProjectedTimelineItem =
  | ProjectedUserMessageItem
  | ProjectedUserVisibleMessageItem
  | ProjectedInteractiveQuestionItem
  | ProjectedStatusUpdateItem
  | ProjectedToolActivityItem;

export interface ProjectedSessionState {
  readonly events: readonly ConvEvent[];
  readonly items: readonly ProjectedTimelineItem[];
  readonly userVisibleMessages: readonly ProjectedUserVisibleMessageItem[];
}

export interface ProjectSessionEventsOptions {
  /** Include non-synthetic `user_message` items in the returned list (default `true`). */
  includeUserMessages?: boolean;
}

export interface MergeProjectedSessionEventsOptions extends ProjectSessionEventsOptions {
  /** `"replace"` clears prior events (e.g. session switch); all other modes merge idempotently. */
  mode?: "merge" | "append" | "prepend" | "reconnect" | "replace";
}

export interface ExtractUserVisibleMessagesOptions {
  /** When `true`, also include unconfirmed (`pending` / `rejected` / `failed`) tool messages. Default `false`. */
  includeUnconfirmed?: boolean;
}

/** Metadata attached to a promoted native assistant row in Desktop/Mobile timeline folders. */
export interface PromotedToolMessageMeta {
  callId: string;
  toolName: string;
  channel: Exclude<UserVisibleMessageChannel, "assistant">;
  text: string;
  title?: string;
  deliveryState: "accepted" | "delivered";
  resultEventId: string;
  /** Index of the confirming `tool_result` in the evaluated `events` array. */
  resultIndex: number;
  isRetry?: boolean;
  retryOfCallId?: string;
}

export interface UserVisibleToolPromotionPlan {
  /** Exact `tool_call` array index -> confirmed message metadata to emit as a first-class assistant row. */
  readonly promotedByCallIndex: ReadonlyMap<number, PromotedToolMessageMeta>;
  /** Exact `tool_result` array indices consumed by promoted messages (including same-turn duplicate receipts). */
  readonly suppressedResultIndices: ReadonlySet<number>;
  /** Scope keys (`session\0callId`) promoted in the trailing open turn (for incremental fold cache handoff). */
  readonly trailingPromotedScopeCalls: ReadonlySet<string>;
  /** True while any valid user-visible message `tool_call` in the stream is still awaiting confirmation. */
  readonly hasUnconfirmedCall: boolean;
}

type ToolWireEvent = Extract<ConvEvent, { kind: "tool_call" | "tool_result" }>;

/**
 * Semantic-preserving normalization for assistant echo deduplication and retry matching.
 * Normalizes ONLY line endings (`\r\n`/`\r` -> `\n`) and outer leading/trailing edge whitespace/BOM.
 * NEVER deletes internal spaces, Markdown indentation, hard line breaks (`  \n`), newlines (`\n`),
 * or Unicode ZWJ (`\u200D`), preventing distinct messages from being mistakenly collapsed.
 */
export function normalizeAssistantDedupText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, "");
}

function normalizeRetryKey(text: string): string {
  return normalizeAssistantDedupText(text);
}

function compareEventsSafe(a: ConvEvent, b: ConvEvent): number {
  const aPos = a.pos as unknown;
  const bPos = b.pos as unknown;
  if ((aPos !== undefined && typeof aPos !== "string") || (bPos !== undefined && typeof bPos !== "string")) {
    return compareConvEvents(
      aPos !== undefined && typeof aPos !== "string" ? ({ ...a, pos: String(aPos) } as ConvEvent) : a,
      bPos !== undefined && typeof bPos !== "string" ? ({ ...b, pos: String(bPos) } as ConvEvent) : b,
    );
  }
  return compareConvEvents(a, b);
}

function payloadRichness(ev: ConvEvent): number {
  if (ev.kind === "tool_call") {
    if (ev.input == null) return 0;
    if (typeof ev.input === "string") return ev.input.trim().length;
    try { return JSON.stringify(ev.input).length; } catch { return 1; }
  }
  if (ev.kind === "tool_result") {
    const out = typeof ev.output === "string" ? ev.output.trim() : "";
    const errBonus = ev.is_error ? 20_000 : 0;
    const nonReceiptBonus = out && !isAsyncQuestionAcceptedOutput(out) ? 10_000 : 0;
    return errBonus + nonReceiptBonus + out.length;
  }
  return "text" in ev && typeof ev.text === "string" ? ev.text.length : 0;
}

function pickPreferredEvent(prev: ConvEvent, next: ConvEvent): ConvEvent {
  if (prev === next) return prev;
  if (prev.kind !== next.kind) return next;
  if (Boolean(prev.partial) !== Boolean(next.partial)) return next.partial ? prev : next;
  if (prev.kind === "tool_result" && next.kind === "tool_result" && prev.is_error !== next.is_error) {
    return next.is_error ? next : prev;
  }
  const prevHasPos = typeof prev.pos === "string" && prev.pos.trim().length > 0;
  const nextHasPos = typeof next.pos === "string" && next.pos.trim().length > 0;
  const prevRich = payloadRichness(prev);
  const nextRich = payloadRichness(next);
  if (prevHasPos !== nextHasPos) {
    const withPos = nextHasPos ? next : prev;
    const withoutPos = nextHasPos ? prev : next;
    if (payloadRichness(withoutPos) > payloadRichness(withPos)) {
      if (withPos.kind === "tool_call" && withoutPos.kind === "tool_call") {
        return { ...withPos, input: withoutPos.input, ts: Math.max(withPos.ts, withoutPos.ts) };
      }
      if (withPos.kind === "tool_result" && withoutPos.kind === "tool_result") {
        return { ...withPos, output: withoutPos.output, is_error: withoutPos.is_error, ts: Math.max(withPos.ts, withoutPos.ts) };
      }
      if (withPos.kind === "assistant_message" && withoutPos.kind === "assistant_message") {
        return { ...withPos, text: withoutPos.text, ts: Math.max(withPos.ts, withoutPos.ts) };
      }
    }
    return withPos;
  }
  if (nextRich !== prevRich) return nextRich > prevRich ? next : prev;
  return compareEventsSafe(next, prev) >= 0 ? next : prev;
}

function compatibleToolNames(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const pa = splitToolNamespace(a);
  const pb = splitToolNamespace(b);
  return Boolean(pa && pb && pa.compact === pb.compact);
}

/**
 * Deduplicates and canonically orders a raw `ConvEvent` stream so history fetch, initial render,
 * live streaming increments, older-page prepends, and out-of-order reconnect overlaps converge
 * to the exact same sequence. Distinct `call_id`s are NEVER merged by text.
 */
export function canonicalizeSessionEvents(events: readonly ConvEvent[]): ConvEvent[] {
  if (events.length === 0) return [];
  const byId = new Map<string, ConvEvent>();
  for (const ev of events) {
    const cur = byId.get(ev.id);
    byId.set(ev.id, cur ? pickPreferredEvent(cur, ev) : ev);
  }
  const uniqueById = [...byId.values()];

  const persistedTools = new Map<string, ToolWireEvent[]>();
  for (const ev of uniqueById) {
    if ((ev.kind === "tool_call" || ev.kind === "tool_result") && ev.call_id && ev.pos) {
      const k = `${ev.session}\u0000${ev.kind}\u0000${ev.call_id}`;
      let list = persistedTools.get(k);
      if (!list) { list = []; persistedTools.set(k, list); }
      list.push(ev);
    }
  }

  const collapsed = new Map<string, ConvEvent>();
  const droppedShadowIds = new Set<string>();
  for (const ev of uniqueById) {
    if ((ev.kind === "tool_call" || ev.kind === "tool_result") && ev.call_id && !ev.pos) {
      const candidates = persistedTools.get(`${ev.session}\u0000${ev.kind}\u0000${ev.call_id}`);
      if (candidates && candidates.length > 0) {
        let best: ToolWireEvent | undefined;
        let bestDiff = Infinity;
        for (const cand of candidates) {
          if (!compatibleToolNames(cand.name, ev.name)) continue;
          const diff = Math.abs((cand.ts || 0) - (ev.ts || 0));
          if (diff < bestDiff) { bestDiff = diff; best = cand; }
        }
        if (best) {
          collapsed.set(best.id, pickPreferredEvent(collapsed.get(best.id) ?? best, ev));
          droppedShadowIds.add(ev.id);
          continue;
        }
      }
    }
    if (!collapsed.has(ev.id)) collapsed.set(ev.id, ev);
  }

  const sorted = [...collapsed.values()].filter((ev) => !droppedShadowIds.has(ev.id)).sort(compareEventsSafe);
  const out: ConvEvent[] = [];
  const turnCallIdx = new Map<string, number>();
  const turnResIdx = new Map<string, number>();

  for (const ev of sorted) {
    if ((ev.kind === "user_message" && !ev.synthetic) || ev.kind === "turn_end") {
      turnCallIdx.clear();
      turnResIdx.clear();
      out.push(ev);
      continue;
    }
    if (ev.kind === "tool_call" && ev.call_id) {
      const key = `${ev.session}\u0000${ev.call_id}`;
      const idx = turnCallIdx.get(key);
      if (idx !== undefined && out[idx]!.kind === "tool_call" && compatibleToolNames(out[idx]!.name, ev.name)) {
        out[idx] = pickPreferredEvent(out[idx]!, ev);
        continue;
      }
      turnCallIdx.set(key, out.length);
      out.push(ev);
      continue;
    }
    if (ev.kind === "tool_result" && ev.call_id) {
      const key = `${ev.session}\u0000${ev.call_id}`;
      const idx = turnResIdx.get(key);
      if (idx !== undefined && out[idx]!.kind === "tool_result") {
        out[idx] = pickPreferredEvent(out[idx]!, ev);
        continue;
      }
      turnResIdx.set(key, out.length);
      out.push(ev);
      continue;
    }
    if (ev.kind === "assistant_message") {
      const prev = out[out.length - 1];
      if (prev?.kind === "assistant_message" && prev.session === ev.session) {
        const samePos = Boolean(prev.pos && ev.pos && prev.pos === ev.pos);
        const a = normalizeAssistantDedupText(prev.text);
        const b = normalizeAssistantDedupText(ev.text);
        const progressive =
          (Boolean(prev.partial) && Boolean(a) && b.startsWith(a)) ||
          (Boolean(ev.partial) && Boolean(b) && a.startsWith(b));
        if (progressive || (samePos && a === b)) {
          out[out.length - 1] = pickPreferredEvent(prev, ev);
          continue;
        }
      }
    }
    out.push(ev);
  }
  return out;
}

/**
 * Resolves which `user_visible_message` tool calls in an ordered `ConvEvent` array have a valid
 * payload AND a matching same-session, same-turn confirmed acceptance `tool_result`.
 * Shared single-source helper for Desktop `chatFold.ts`, Mobile `chatFold.ts`, and Hostd.
 */
export function resolveUserVisibleToolPromotions(
  events: readonly ConvEvent[],
  priorPromotedScopeCalls?: ReadonlySet<string>,
): UserVisibleToolPromotionPlan {
  interface PendingCall {
    index: number;
    session: string;
    callId: string;
    toolName: string;
    isAsync: boolean;
    text: string;
    title?: string;
    retryOfCallId?: string;
  }

  const promotedByCallIndex = new Map<number, PromotedToolMessageMeta>();
  const suppressedResultIndices = new Set<number>();
  const openByScopeCall = new Map<string, PendingCall[]>();
  const promotedScopeCalls = new Set<string>(priorPromotedScopeCalls);
  const failedCallByNormText = new Map<string, string>();
  let hasUnconfirmedCall = false;

  const clearTurn = () => {
    if (openByScopeCall.size > 0) openByScopeCall.clear();
    if (promotedScopeCalls.size > 0) promotedScopeCalls.clear();
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if ((ev.kind === "user_message" && !ev.synthetic) || ev.kind === "turn_end") {
      clearTurn();
      continue;
    }
    if (ev.kind === "tool_call") {
      if (!ev.call_id || !isUserVisibleMessageToolName(ev.name)) continue;
      const payload = extractUserVisibleMessagePayload(ev.input);
      if (!payload) continue;
      const scopeKey = `${ev.session}\u0000${ev.call_id}`;
      const normKey = normalizeRetryKey(payload.text);
      const priorFailed = normKey ? failedCallByNormText.get(normKey) : undefined;
      const entry: PendingCall = {
        index: i,
        session: ev.session,
        callId: ev.call_id,
        toolName: ev.name,
        isAsync: isAsyncUserVisibleMessageToolName(ev.name),
        text: payload.text,
        ...(payload.title ? { title: payload.title } : {}),
        ...(priorFailed && priorFailed !== ev.call_id ? { retryOfCallId: priorFailed } : {}),
      };
      let q = openByScopeCall.get(scopeKey);
      if (!q) { q = []; openByScopeCall.set(scopeKey, q); }
      q.push(entry);
      continue;
    }
    if (ev.kind === "tool_result" && ev.call_id) {
      if (openByScopeCall.size === 0 && promotedScopeCalls.size === 0) continue;
      const scopeKey = `${ev.session}\u0000${ev.call_id}`;
      const q = openByScopeCall.get(scopeKey);
      if (q && q.length > 0) {
        const call = q.length === 1 ? q.pop()! : q.shift()!;
        if (q.length === 0) openByScopeCall.delete(scopeKey);
        const parsed = parseUserVisibleToolResult(ev.output, ev.is_error, call.isAsync);
        if (parsed.confirmed && (parsed.deliveryState === "accepted" || parsed.deliveryState === "delivered")) {
          promotedByCallIndex.set(call.index, {
            callId: call.callId,
            toolName: call.toolName,
            channel: call.isAsync ? "async_message_tool" : "message_tool",
            text: call.text,
            ...(call.title ? { title: call.title } : {}),
            deliveryState: parsed.deliveryState,
            resultEventId: ev.id,
            resultIndex: i,
            ...(call.retryOfCallId ? { isRetry: true, retryOfCallId: call.retryOfCallId } : {}),
          });
          suppressedResultIndices.add(i);
          promotedScopeCalls.add(scopeKey);
        } else {
          const nk = normalizeRetryKey(call.text);
          if (nk) failedCallByNormText.set(nk, call.callId);
        }
        continue;
      }
      if (promotedScopeCalls.has(scopeKey)) {
        // Duplicate receipt for an already-promoted call in the same turn: suppress raw JSON noise.
        suppressedResultIndices.add(i);
      }
    }
  }

  for (const q of openByScopeCall.values()) {
    if (q.length > 0) {
      hasUnconfirmedCall = true;
      break;
    }
  }
  return {
    promotedByCallIndex,
    suppressedResultIndices,
    trailingPromotedScopeCalls: promotedScopeCalls,
    hasUnconfirmedCall,
  };
}

/**
 * Projects raw `ConvEvent` streams into the authoritative cross-client discriminated union:
 * `user_visible_message` | `interactive_question` | `status_update` | `tool_activity` | `user_message`.
 * Strictly pairs `tool_call` and `tool_result` by `(session, call_id)` within turn boundaries,
 * never merges distinct `call_id`s by text, and never projects private reasoning into user-visible text.
 */
export function projectSessionEvents(
  events: readonly ConvEvent[],
  options: ProjectSessionEventsOptions = {},
): ProjectedTimelineItem[] {
  const includeUserMessages = options.includeUserMessages !== false;
  const canonical = canonicalizeSessionEvents(events);
  const items: ProjectedTimelineItem[] = [];
  const callIdCounts = new Map<string, number>();
  const openByScopeCall = new Map<string, ProjectedTimelineItem[]>();
  const openQuestions: ProjectedInteractiveQuestionItem[] = [];
  const failedMessageCallByNormText = new Map<string, string>();
  const completedItemByScopeCall = new Map<string, ProjectedTimelineItem>();
  const promotedScopeCalls = new Set<string>();

  const nextCallItemId = (callId: string): string => {
    const n = (callIdCounts.get(callId) ?? 0) + 1;
    callIdCounts.set(callId, n);
    return n === 1 ? `call:${callId}` : `call:${callId}#${n}`;
  };
  const scopeKeyOf = (session: string, callId: string) => `${session}\u0000${callId}`;
  const pushOpen = (scopeKey: string, item: ProjectedTimelineItem) => {
    let q = openByScopeCall.get(scopeKey);
    if (!q) { q = []; openByScopeCall.set(scopeKey, q); }
    q.push(item);
  };
  const shiftOpen = (scopeKey: string): ProjectedTimelineItem | undefined => {
    const q = openByScopeCall.get(scopeKey);
    if (!q || q.length === 0) return undefined;
    const item = q.length === 1 ? q.pop()! : q.shift()!;
    if (q.length === 0) openByScopeCall.delete(scopeKey);
    return item;
  };
  const removeOpen = (scopeKey: string, target: ProjectedTimelineItem) => {
    const q = openByScopeCall.get(scopeKey);
    if (!q) return;
    const idx = q.indexOf(target);
    if (idx >= 0) { q.splice(idx, 1); if (q.length === 0) openByScopeCall.delete(scopeKey); }
  };

  for (const ev of canonical) {
    if (ev.kind === "reasoning" || ev.kind === "turn_start" || ev.kind === "usage" || ev.kind === "system") continue;
    if (ev.kind === "turn_end") {
      // Turn end closes pending user-visible message & ordinary tool pairings for that turn;
      // async interactive questions remain open until a user_message answers them.
      for (const [k, q] of openByScopeCall.entries()) {
        const kept = q.filter((it) => it.kind === "interactive_question" && !it.answered);
        if (kept.length > 0) openByScopeCall.set(k, kept);
        else openByScopeCall.delete(k);
      }
      promotedScopeCalls.clear();
      continue;
    }

    if (ev.kind === "user_message") {
      if (ev.synthetic) continue;
      const cleanUserText = ev.text.trim();
      if (!cleanUserText) continue;
      for (const qItem of openQuestions) {
        if (qItem.answered) continue;
        qItem.answered = true;
        qItem.pending = false;
        qItem.answeredBy = "user_message";
        qItem.answerSummary = clipProjectedText(cleanUserText, 96);
        if (qItem.answers.length === 0) {
          const firstQ = qItem.questions[0];
          qItem.answers = [{
            ...(firstQ?.question ? { question: firstQ.question } : {}),
            ...(firstQ?.header ? { header: firstQ.header } : {}),
            answers: [clipProjectedText(cleanUserText, 120)],
            matchedOptionIndices: [],
            isCustom: true,
          }];
        }
        removeOpen(scopeKeyOf(ev.session, qItem.callId), qItem);
      }
      openQuestions.length = 0;
      openByScopeCall.clear();
      promotedScopeCalls.clear();
      if (includeUserMessages) {
        items.push({ kind: "user_message", id: ev.id, sourceEventId: ev.id, text: cleanUserText, ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}) });
      }
      continue;
    }

    if (ev.kind === "assistant_message") {
      const visibleText = stripPrivateReasoningBlocks(ev.text);
      if (!visibleText.trim()) continue;
      items.push({
        kind: "user_visible_message", id: ev.id, sourceEventId: ev.id, source: "assistant_message", channel: "assistant",
        text: visibleText, deliveryState: ev.partial ? "pending" : "delivered", confirmed: !ev.partial,
        ...(ev.model ? { model: ev.model } : {}), ...(ev.partial !== undefined ? { partial: ev.partial } : {}),
        ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
      });
      continue;
    }

    if (ev.kind === "tool_call") {
      const callId = ev.call_id || ev.id;
      const sk = scopeKeyOf(ev.session, callId);
      const semantic = classifySessionToolKind(ev.name);
      if (semantic === "user_visible_message") {
        const parsed = extractUserVisibleMessagePayload(ev.input);
        if (!parsed) {
          // Malformed, missing, non-string, or whitespace-only payload NEVER becomes a user-visible message.
          const bad: ProjectedToolActivityItem = {
            kind: "tool_activity", id: nextCallItemId(callId), sourceEventId: ev.id, toolName: ev.name, callId,
            input: ev.input, running: true, isError: false, ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
          };
          pushOpen(sk, bad);
          items.push(bad);
          continue;
        }
        const isAsync = isAsyncUserVisibleMessageToolName(ev.name);
        const normKey = normalizeRetryKey(parsed.text);
        const priorFailed = normKey ? failedMessageCallByNormText.get(normKey) : undefined;
        const item: ProjectedUserVisibleMessageItem = {
          kind: "user_visible_message", id: nextCallItemId(callId), sourceEventId: ev.id, source: "tool_call",
          channel: isAsync ? "async_message_tool" : "message_tool", toolName: ev.name, callId, text: parsed.text,
          ...(parsed.title ? { title: parsed.title } : {}), deliveryState: "pending", confirmed: false,
          ...(priorFailed && priorFailed !== callId ? { isRetry: true, retryOfCallId: priorFailed } : {}),
          receiptSuppressed: true, ...(ev.partial !== undefined ? { partial: ev.partial } : {}),
          ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
        };
        pushOpen(sk, item);
        items.push(item);
        continue;
      }
      if (semantic === "interactive_question") {
        const parsedQ = parseAskQuestionInput(ev.input);
        const qItem: ProjectedInteractiveQuestionItem = {
          kind: "interactive_question", id: nextCallItemId(callId), sourceEventId: ev.id, toolName: ev.name, callId,
          isAsync: isAsyncQuestionToolName(ev.name), questions: parsedQ.questions,
          prompt: summarizeAskQuestionInput(ev.input, 120), multiSelect: parsedQ.questions.some((q) => Boolean(q.multiSelect)),
          answered: false, answers: [], pending: true, ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
        };
        pushOpen(sk, qItem);
        openQuestions.push(qItem);
        items.push(qItem);
        continue;
      }
      if (semantic === "status_update") {
        const sp = parseStatusUpdatePayload(ev.name, ev.input);
        const sItem: ProjectedStatusUpdateItem = {
          kind: "status_update", id: nextCallItemId(callId), sourceEventId: ev.id, toolName: ev.name, callId,
          summary: sp.summary, ...(sp.detail ? { detail: sp.detail } : {}), steps: sp.steps,
          completedCount: sp.steps.filter((s) => s.status === "completed").length, totalCount: sp.steps.length,
          running: true, isError: false, ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
        };
        pushOpen(sk, sItem);
        items.push(sItem);
        continue;
      }
      const tItem: ProjectedToolActivityItem = {
        kind: "tool_activity", id: nextCallItemId(callId), sourceEventId: ev.id, toolName: ev.name, callId,
        input: ev.input, running: true, isError: false, ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
      };
      pushOpen(sk, tItem);
      items.push(tItem);
      continue;
    }

    if (ev.kind === "tool_result") {
      const callId = ev.call_id;
      const sk = callId ? scopeKeyOf(ev.session, callId) : "";
      let target = sk ? shiftOpen(sk) : undefined;
      if (!target && sk) {
        if (promotedScopeCalls.has(sk)) continue; // Duplicate receipt for already-confirmed call in same turn.
        const prevDone = completedItemByScopeCall.get(sk);
        if (prevDone && prevDone.kind !== "user_message" && prevDone.resultEventId === ev.id) target = prevDone;
      }
      if (!target && openQuestions.length > 0) {
        for (let i = openQuestions.length - 1; i >= 0; i -= 1) {
          const cand = openQuestions[i]!;
          if (!cand.answered && isAskQuestionResultOutput(ev.output, cand.questions)) {
            target = cand;
            removeOpen(scopeKeyOf(ev.session, cand.callId), cand);
            break;
          }
        }
      }
      if (!target) {
        const resSem = classifySessionToolKind(ev.name);
        if (resSem === "user_visible_message") {
          const pr = parseUserVisibleToolResult(ev.output, ev.is_error, isAsyncUserVisibleMessageToolName(ev.name));
          if (pr.isPureReceipt && pr.confirmed) continue;
        }
        if (resSem === "interactive_question" && isAsyncQuestionToolName(ev.name) && !ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) continue;
        const orphan: ProjectedToolActivityItem = {
          kind: "tool_activity", id: nextCallItemId(callId || ev.id), sourceEventId: ev.id, resultEventId: ev.id,
          toolName: ev.name || "tool", callId: callId || ev.id, input: undefined, output: ev.output,
          running: false, isError: Boolean(ev.is_error), ts: ev.ts, ...(ev.pos ? { pos: ev.pos } : {}),
        };
        if (sk) completedItemByScopeCall.set(sk, orphan);
        items.push(orphan);
        continue;
      }
      if (target.kind === "user_visible_message") {
        const pr = parseUserVisibleToolResult(ev.output, ev.is_error, target.channel === "async_message_tool");
        target.resultEventId = ev.id;
        target.deliveryState = pr.deliveryState;
        target.confirmed = pr.confirmed;
        target.receiptSuppressed = pr.receiptSuppressed;
        if (pr.deliveryReason) target.deliveryReason = pr.deliveryReason;
        else delete target.deliveryReason;
        if (pr.confirmed && sk) promotedScopeCalls.add(sk);
        const nk = normalizeRetryKey(target.text);
        if (nk && target.callId && !pr.confirmed) failedMessageCallByNormText.set(nk, target.callId);
        if (sk) completedItemByScopeCall.set(sk, target);
        continue;
      }
      if (target.kind === "interactive_question") {
        target.resultEventId = ev.id;
        if (target.isAsync && !ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) {
          if (sk) pushOpen(sk, target);
          continue;
        }
        const pr = target.isAsync ? parseUserVisibleToolResult(ev.output, ev.is_error, true) : null;
        if (pr && !pr.confirmed) {
          target.answered = true;
          target.pending = false;
          target.answeredBy = "cancelled";
          if (pr.deliveryReason) target.answerSummary = pr.deliveryReason;
        } else {
          const answers = extractAskQuestionAnswers(ev.output, target.questions);
          const summary = summarizeAskQuestionAnswer(ev.output, target.questions, 96);
          target.answered = true;
          target.pending = false;
          target.answeredBy = answers.length > 0 && answers.every((a) => Boolean(a.cancelled)) ? "cancelled" : "tool_result";
          target.answers = answers;
          if (summary) target.answerSummary = summary;
        }
        const qIdx = openQuestions.indexOf(target);
        if (qIdx >= 0) openQuestions.splice(qIdx, 1);
        if (sk) completedItemByScopeCall.set(sk, target);
        continue;
      }
      if (target.kind === "status_update") {
        target.resultEventId = ev.id;
        target.running = false;
        target.isError = Boolean(ev.is_error);
        if (sk) completedItemByScopeCall.set(sk, target);
        continue;
      }
      if (target.kind === "tool_activity") {
        target.resultEventId = ev.id;
        target.output = ev.output;
        target.running = false;
        target.isError = Boolean(ev.is_error);
        if (sk) completedItemByScopeCall.set(sk, target);
      }
    }
  }
  return items;
}

/** Shared dual-ID finalized assistant echo coalescing window (15s), keeping Desktop & Mobile in lockstep. */
export const FINAL_ASSISTANT_DUP_WINDOW_MS = 15_000;

/**
 * Single-source predicate for coalescing adjacent finalized duplicate `assistant_message` echoes
 * with different IDs (`same pos` or `<= windowMs`). Promoted tool-message rows are NEVER coalesced.
 */
export function canCoalesceFinalDuplicateAssistant(
  prev: { id: string; ts: number; pos?: string; text?: string; normText?: string; fromProjectedTool?: boolean },
  next: { id: string; ts: number; pos?: string; text?: string; normText?: string; partial?: boolean; fromProjectedTool?: boolean },
  windowMs = FINAL_ASSISTANT_DUP_WINDOW_MS,
): boolean {
  if (next.partial) return false;
  if (prev.fromProjectedTool || next.fromProjectedTool) return false;
  if (prev.id === next.id) return false;
  const prevNorm = prev.normText ?? normalizeAssistantDedupText(prev.text ?? "");
  const nextNorm = next.normText ?? normalizeAssistantDedupText(next.text ?? "");
  if (!prevNorm || prevNorm !== nextNorm) return false;
  if (Boolean(prev.pos) && Boolean(next.pos) && prev.pos === next.pos) return true;
  return Math.abs((next.ts || 0) - (prev.ts || 0)) <= windowMs;
}

/** Extracts user-visible messages in exact chronological order (confirmed messages only by default). */
export function extractUserVisibleMessages(
  items: readonly ProjectedTimelineItem[],
  options: ExtractUserVisibleMessagesOptions = {},
): ProjectedUserVisibleMessageItem[] {
  return items.filter(
    (item): item is ProjectedUserVisibleMessageItem =>
      item.kind === "user_visible_message" && (options.includeUnconfirmed ? true : item.confirmed),
  );
}

/** Builds an initial `ProjectedSessionState` from a full or empty `ConvEvent` snapshot. */
export function createProjectedSessionState(
  initialEvents: readonly ConvEvent[] = [],
  options: ProjectSessionEventsOptions = {},
): ProjectedSessionState {
  const canonical = canonicalizeSessionEvents(initialEvents);
  const items = projectSessionEvents(canonical, options);
  return { events: canonical, items, userVisibleMessages: extractUserVisibleMessages(items) };
}

/** Unified pure reducer across history, initial render, live streaming, older-page prepends, and reconnect overlaps. */
export function mergeProjectedSessionEvents(
  prev: ProjectedSessionState | readonly ConvEvent[],
  incoming: readonly ConvEvent[],
  options: MergeProjectedSessionEventsOptions = {},
): ProjectedSessionState {
  const prevEvents = Array.isArray(prev) ? prev : (prev as ProjectedSessionState).events;
  if (options.mode === "replace") return createProjectedSessionState(incoming, options);
  if (incoming.length === 0) {
    return Array.isArray(prev) ? createProjectedSessionState(prevEvents, options) : (prev as ProjectedSessionState);
  }
  const combined = options.mode === "prepend" ? [...incoming, ...prevEvents] : [...prevEvents, ...incoming];
  return createProjectedSessionState(combined, options);
}
