import {
  classifySessionToolKind,
  extractUserVisibleMessagePayload,
  isAsyncUserVisibleMessageToolName,
  isUserVisibleMessageToolName,
  parseUserVisibleToolResult,
  projectSessionEvents,
  resolveUserVisibleToolPromotions,
  stripPrivateReasoningBlocks,
  summarizeUserVisibleMessageToolInput,
  type ConvEvent,
  type ProjectedInteractiveQuestionItem,
  type ProjectedStatusUpdateItem,
  type PromotedToolMessageMeta,
  type UserVisibleMessageChannel,
  type UserVisibleMessageDeliveryState,
} from "@herdr-pocket/protocol";
import type { ChatRow, ParsedTodoEntry, ToolCategory, ToolSeriesChip, ToolStep, TurnEntry } from "./chatFold";

export interface ProjectedAssistantMeta {
  channel: UserVisibleMessageChannel;
  toolName?: string;
  callId?: string;
  deliveryState: UserVisibleMessageDeliveryState;
  deliveryReason?: string;
  isRetry?: boolean;
  retryOfCallId?: string;
  /** Accessible provenance detail placed on hover title / aria-label (never a visible badge in reading flow). */
  provenanceTitle: string;
  title?: string;
}

export interface DesktopTimelineItem {
  key: string;
  row: ChatRow;
  originRow: ChatRow;
  isOriginTailPart: boolean;
  projectedMeta?: ProjectedAssistantMeta;
  projectedQuestion?: ProjectedInteractiveQuestionItem;
  projectedStatus?: ProjectedStatusUpdateItem;
}

const PROJECTION_SESSION = "__desktop_timeline__";

export function formatProjectedMessageProvenance(
  meta: Pick<PromotedToolMessageMeta, "toolName" | "isRetry">,
): string {
  const parts = [meta.toolName ? `消息来源：${meta.toolName}` : "消息来源：会话同步"];
  if (meta.isRetry) parts.push("重发已送达");
  return parts.join(" · ");
}

export function formatProjectedToolStepLabel(name: string, step?: ToolStep): string | null {
  const semantic = classifySessionToolKind(name);
  if (semantic === "interactive_question") return "向你确认";
  if (semantic === "status_update") return "更新计划";
  if (semantic === "user_visible_message") {
    if (!step?.result) return "发送中";
    const parsed = parseUserVisibleToolResult(step.result.output, step.result.is_error, isAsyncUserVisibleMessageToolName(name));
    if (parsed.deliveryState === "rejected") return "未发出";
    if (parsed.deliveryState === "failed") return "发送失败";
    return "消息发送";
  }
  return null;
}

/** Returns clean plain-text preview for user-visible message tools so raw `{"message":...}` JSON never leaks. */
export function formatProjectedToolStepPreview(step: Pick<ToolStep, "name" | "input" | "summary">): string {
  if (isUserVisibleMessageToolName(step.name)) {
    return summarizeUserVisibleMessageToolInput(step.input, 96);
  }
  return step.summary;
}

export function toTodoChecklistEntries(statusItem?: ProjectedStatusUpdateItem): ParsedTodoEntry[] {
  if (!statusItem || statusItem.steps.length === 0) return [];
  return statusItem.steps.map((s) => ({
    text: s.text,
    done: s.status === "completed",
    active: s.status === "in_progress",
  }));
}

function buildMetaFromPromoted(promoted: PromotedToolMessageMeta): ProjectedAssistantMeta {
  return {
    channel: promoted.channel,
    toolName: promoted.toolName,
    callId: promoted.callId,
    deliveryState: promoted.deliveryState,
    ...(promoted.isRetry ? { isRetry: true } : {}),
    ...(promoted.retryOfCallId ? { retryOfCallId: promoted.retryOfCallId } : {}),
    ...(promoted.title ? { title: promoted.title } : {}),
    provenanceTitle: formatProjectedMessageProvenance(promoted),
  };
}

function pushSyntheticEventsForStep(out: ConvEvent[], step: ToolStep, fallbackSession: string, pos?: string): void {
  const callId = step.callId || step.id;
  const callSession = step.session || fallbackSession;
  out.push({
    kind: "tool_call",
    id: step.id,
    session: callSession,
    ts: step.ts,
    ...(pos ? { pos } : {}),
    call_id: callId,
    name: step.name,
    input: step.input,
  });
  if (step.result) {
    out.push({
      kind: "tool_result",
      id: step.result.id || `${step.id}:result`,
      session: step.result.session || callSession,
      ts: step.result.ts || step.ts,
      ...(step.result.pos ? { pos: step.result.pos } : {}),
      call_id: step.result.call_id || callId,
      name: step.result.name || step.name,
      output: step.result.output,
      is_error: Boolean(step.result.is_error),
    });
  }
}

function rebuildActivityGroupSlice(
  origin: Extract<ChatRow, { kind: "activity_group" }>,
  entries: TurnEntry[],
  sliceIdx: number,
): ChatRow | null {
  if (entries.length === 0) return null;
  const tools: ToolStep[] = [];
  const thoughts: string[] = [];
  const notes: Array<{ summary: string; text: string }> = [];
  let streamingThinking = false;
  for (const en of entries) {
    if (en.kind === "tool") tools.push(en.step);
    else if (en.kind === "thinking") {
      thoughts.push(en.text);
      if (en.streaming) streamingThinking = true;
    } else {
      notes.push({ summary: en.summary, text: en.text });
    }
  }
  const first = entries[0]!;
  const last = entries[entries.length - 1]!;
  if (tools.length === 0 && thoughts.length === 1 && notes.length === 0 && first.kind === "thinking") {
    return {
      kind: "thinking",
      id: first.id,
      text: first.text,
      ts: first.ts,
      pos: origin.pos,
      ...(first.streaming ? { streaming: true } : {}),
      ...(origin.defaultOpen ? { defaultOpen: true } : {}),
    };
  }
  if (tools.length === 1 && thoughts.length === 0 && notes.length === 0) {
    return {
      kind: "tool",
      id: first.id,
      ts: first.ts,
      pos: origin.pos,
      step: tools[0]!,
    };
  }
  const runningSteps = tools.filter((t) => t.running);
  const failedCount = tools.filter((t) => t.isError).length;
  const activeStep = runningSteps[runningSteps.length - 1];
  const running = runningSteps.length > 0 || streamingThinking;
  const seriesMap = new Map<string, ToolSeriesChip>();
  for (const t of tools) {
    const prev = seriesMap.get(t.name);
    if (prev) {
      prev.count += 1;
      if (t.running) prev.running = true;
      if (t.isError) prev.error = true;
    } else {
      seriesMap.set(t.name, { name: t.name, category: t.category as ToolCategory, count: 1, running: t.running, error: t.isError });
    }
  }
  const headline = runningSteps.length > 0
    ? tools.length > 1 ? `正在执行 · 已调用 ${tools.length} 个工具` : "正在执行"
    : streamingThinking
      ? tools.length > 0 ? `思考中… · 已调用 ${tools.length} 个工具` : "思考中…"
      : tools.length > 0
        ? `已调用 ${tools.length} 个工具`
        : thoughts.length > 0
          ? `思考与分析（${thoughts.length} 段）`
          : `状态与记录（${notes.length} 条）`;
  const detailLine = activeStep
    ? (activeStep.summary ? `${activeStep.name} · ${activeStep.summary}` : activeStep.name)
    : failedCount > 0
      ? `${failedCount} 个失败`
      : origin.detailLine;

  return {
    ...origin,
    id: sliceIdx === 0 ? origin.id : `${origin.id}:part:${sliceIdx}`,
    ts: first.ts,
    endTs: Math.max(first.ts, last.ts),
    tools,
    thoughts,
    notes,
    entries,
    running,
    ...(streamingThinking ? { streamingThinking: true } : { streamingThinking: undefined }),
    failedCount,
    headline,
    detailLine,
    activeStep,
    series: [...seriesMap.values()],
  };
}

function rowNeedsSemanticPass(row: ChatRow): boolean {
  if (row.kind === "assistant") {
    return Boolean(row.projectedTool) || row.text.includes("<");
  }
  if (row.kind === "tool") {
    return classifySessionToolKind(row.step.name) !== "tool_activity";
  }
  if (row.kind === "activity_group") {
    return row.entries.some(
      (en) => en.kind === "tool" && classifySessionToolKind(en.step.name) !== "tool_activity",
    );
  }
  return false;
}

/**
 * Projects `ChatRow[]` through `@herdr-pocket/protocol` (`projectSessionEvents` +
 * `resolveUserVisibleToolPromotions`) so desktop `ChatTimelineRows`:
 * - Displays promoted `send_message_to_user_async` / user-visible message rows with native Markdown & badges
 * - Splits any unpromoted confirmed user-visible message or interactive question out of `activity_group`
 * - Computes exact `interactive_question.answered` across `tool_result` AND subsequent `user` rows
 * - Computes structured `status_update` checklist entries for `update_plan` / `update_steps` / `TodoWrite`
 * - Strips any residual private reasoning tags from assistant bubbles
 * - Preserves `originRow` reference identity for `liveTurnPresentation` (`turn?.owner === originRow`).
 */
export function projectDesktopTimelineRows(rows: readonly ChatRow[]): DesktopTimelineItem[] {
  if (rows.length === 0) return [];

  let needsPass = false;
  for (let i = 0; i < rows.length; i += 1) {
    if (rowNeedsSemanticPass(rows[i]!)) {
      needsPass = true;
      break;
    }
  }
  if (!needsPass) {
    return rows.map((row) => ({
      key: row.id,
      row,
      originRow: row,
      isOriginTailPart: true,
    }));
  }

  // Synthesize chronological ConvEvents across rows so `@herdr-pocket/protocol` resolves
  // cross-row `interactive_question.answered` (subsequent user rows) and confirmed tool promotions.
  let inferredSession = PROJECTION_SESSION;
  for (const row of rows) {
    if (row.kind === "tool" && row.step.session) { inferredSession = row.step.session; break; }
    if (row.kind === "activity_group") {
      const s = row.tools.find((t) => Boolean(t.session))?.session;
      if (s) { inferredSession = s; break; }
    }
  }
  const syntheticEvents: ConvEvent[] = [];
  for (const row of rows) {
    if (row.kind === "user") {
      syntheticEvents.push({
        kind: "user_message",
        id: row.id,
        session: inferredSession,
        ts: row.ts,
        ...(row.pos ? { pos: row.pos } : {}),
        text: row.text,
      });
    } else if (row.kind === "turn_end") {
      syntheticEvents.push({
        kind: "turn_end",
        id: row.id,
        session: inferredSession,
        ts: row.ts,
        ...(row.pos ? { pos: row.pos } : {}),
      });
    } else if (row.kind === "tool") {
      pushSyntheticEventsForStep(syntheticEvents, row.step, inferredSession, row.pos);
    } else if (row.kind === "activity_group") {
      for (const en of row.entries) {
        if (en.kind === "tool") pushSyntheticEventsForStep(syntheticEvents, en.step, inferredSession, row.pos);
      }
    }
  }

  const projectedItems = projectSessionEvents(syntheticEvents, { includeUserMessages: false });
  const promoPlan = resolveUserVisibleToolPromotions(syntheticEvents);
  const questionByEventId = new Map<string, ProjectedInteractiveQuestionItem>();
  const statusByEventId = new Map<string, ProjectedStatusUpdateItem>();
  const promotedByEventId = new Map<string, PromotedToolMessageMeta>();

  for (const item of projectedItems) {
    if (item.kind === "interactive_question") questionByEventId.set(item.sourceEventId, item);
    else if (item.kind === "status_update") statusByEventId.set(item.sourceEventId, item);
  }
  for (const [evIdx, meta] of promoPlan.promotedByCallIndex.entries()) {
    const ev = syntheticEvents[evIdx];
    if (ev) promotedByEventId.set(ev.id, meta);
  }

  const out: DesktopTimelineItem[] = [];

  for (const row of rows) {
    if (row.kind === "assistant") {
      const cleaned = stripPrivateReasoningBlocks(row.text);
      if (!cleaned.trim()) continue;
      const nextRow = cleaned === row.text ? row : { ...row, text: cleaned };
      const projectedMeta = row.projectedTool
        ? buildMetaFromPromoted(row.projectedTool)
        : undefined;
      out.push({
        key: row.id,
        row: nextRow,
        originRow: row,
        isOriginTailPart: true,
        ...(projectedMeta ? { projectedMeta } : {}),
      });
      continue;
    }

    if (row.kind === "tool") {
      const promoted = promotedByEventId.get(row.step.id);
      if (promoted) {
        out.push({
          key: row.id,
          row: {
            kind: "assistant",
            id: row.id,
            text: promoted.text,
            ts: row.ts,
            pos: row.pos,
            partial: false,
            projectedTool: promoted,
          },
          originRow: row,
          isOriginTailPart: true,
          projectedMeta: buildMetaFromPromoted(promoted),
        });
        continue;
      }
      // Suppress orphan confirmed pure receipts (`{"accepted": true}`) if a slice started at tool_result.
      if (
        row.step.input === undefined &&
        row.step.result &&
        classifySessionToolKind(row.step.name) === "user_visible_message"
      ) {
        const res = parseUserVisibleToolResult(
          row.step.result.output,
          row.step.result.is_error,
          isAsyncUserVisibleMessageToolName(row.step.name),
        );
        if (res.isPureReceipt && res.confirmed) continue;
      }
      const projectedQuestion = questionByEventId.get(row.step.id);
      const projectedStatus = statusByEventId.get(row.step.id);
      out.push({
        key: row.id,
        row,
        originRow: row,
        isOriginTailPart: true,
        ...(projectedQuestion ? { projectedQuestion } : {}),
        ...(projectedStatus ? { projectedStatus } : {}),
      });
      continue;
    }

    if (row.kind === "activity_group") {
      const hasLiftable = row.entries.some(
        (en) =>
          en.kind === "tool" &&
          (promotedByEventId.has(en.step.id) ||
            questionByEventId.has(en.step.id) ||
            (en.step.input === undefined &&
              Boolean(en.step.result) &&
              classifySessionToolKind(en.step.name) === "user_visible_message" &&
              parseUserVisibleToolResult(
                en.step.result!.output,
                en.step.result!.is_error,
                isAsyncUserVisibleMessageToolName(en.step.name),
              ).confirmed)),
      );
      if (!hasLiftable) {
        out.push({ key: row.id, row, originRow: row, isOriginTailPart: true });
        continue;
      }

      const parts: Array<Omit<DesktopTimelineItem, "isOriginTailPart">> = [];
      let pendingEntries: TurnEntry[] = [];
      let sliceIdx = 0;

      const flushSlice = () => {
        const built = rebuildActivityGroupSlice(row, pendingEntries, sliceIdx);
        pendingEntries = [];
        if (!built) return;
        sliceIdx += 1;
        const statusItem = built.kind === "tool" ? statusByEventId.get(built.step.id) : undefined;
        parts.push({
          key: built.id,
          row: built,
          originRow: row,
          ...(statusItem ? { projectedStatus: statusItem } : {}),
        });
      };

      for (const en of row.entries) {
        if (en.kind === "tool") {
          const promoted = promotedByEventId.get(en.step.id);
          if (promoted) {
            flushSlice();
            parts.push({
              key: en.step.id,
              row: {
                kind: "assistant",
                id: en.step.id,
                text: promoted.text,
                ts: en.ts,
                pos: row.pos,
                partial: false,
                projectedTool: promoted,
              },
              originRow: row,
              projectedMeta: buildMetaFromPromoted(promoted),
            });
            continue;
          }
          const qItem = questionByEventId.get(en.step.id);
          if (qItem) {
            flushSlice();
            parts.push({
              key: en.step.id,
              row: { kind: "tool", id: en.step.id, ts: en.ts, pos: row.pos, step: en.step },
              originRow: row,
              projectedQuestion: qItem,
            });
            continue;
          }
          if (
            en.step.input === undefined &&
            en.step.result &&
            classifySessionToolKind(en.step.name) === "user_visible_message"
          ) {
            const res = parseUserVisibleToolResult(
              en.step.result.output,
              en.step.result.is_error,
              isAsyncUserVisibleMessageToolName(en.step.name),
            );
            if (res.isPureReceipt && res.confirmed) continue;
          }
        }
        pendingEntries.push(en);
      }
      flushSlice();

      for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
        out.push({
          ...parts[pIdx]!,
          isOriginTailPart: pIdx === parts.length - 1,
        });
      }
      continue;
    }

    out.push({ key: row.id, row, originRow: row, isOriginTailPart: true });
  }

  return out;
}

/** Convenience helper for tests/callers inspecting whether a tool step carries valid user-visible text. */
export function hasProjectedUserVisibleText(step: Pick<ToolStep, "name" | "input">): boolean {
  return classifySessionToolKind(step.name) === "user_visible_message" && extractUserVisibleMessagePayload(step.input) !== null;
}
