import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import type { ToolCategory, ToolStep, TurnEntry } from "./chatFold";
import type { ActivityGroupRow, ClassifiedTraceEntry, DeepSeekHeaderSummary } from "./compactTraceMode";

export const DEFAULT_LIVE_PLANNING_LABEL = "正在分析结果并规划下一步…";
export const DEFAULT_LIVE_FOOTER_LABEL = "正在思考并执行…";

const TERSE_PLANNING_LABELS = new Set(["在想", "正在想", "正在思考", "正在思考…"]);

// Only the generated running-title template is a tool identifier. Never search
// within messages, arguments, thinking, or arbitrary labels for these names.
const liveActions = new Map([
  ["image_generate", "生成图片"],
  ["image_edit", "编辑图片"],
  ["image_prompt_refine", "完善图片描述"],
  ["video_generate", "生成视频"],
  ["video_job_status", "查看视频进度"],
  ["video_storyboard", "整理视频分镜"],
  ["web_search", "联网查找资料"],
  ["fetch_webpage", "读取网页正文"],
  ["read_file", "读取文件"],
  ["list_files", "查看目录"],
  ["recall_memories", "查找相关记忆"],
  ["run_command", "运行命令"],
]);

function runningToolAction(title: string): string | null {
  const match = /^执行 ([a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/.exec(title);
  return match ? liveActions.get(match[1]!) ?? "处理这项操作" : null;
}

export function describeAssistantBusyStatus(label: string): string {
  if (!label.startsWith("正在执行 ") || !label.endsWith("…")) return label;
  const batch = /^正在执行 ([1-9][0-9]*) 项操作…$/.exec(label);
  if (batch) return `正在处理 ${batch[1]} 项操作…`;
  const action = runningToolAction(label.slice("正在".length, -1));
  return action ? `正在${action}…` : label;
}

function liveStepTitle(step: AssistantTraceStep, format: (title: string) => string): string {
  if (step.kind === "tool" && step.status === "running") {
    const action = runningToolAction(step.title);
    if (action) return action;
  }
  return format(step.title);
}

/**
 * Returns true when `traceSteps` already carries chronological inline thinking segments
 * (`kind === "thinking"`). Callers suppress the legacy squashed top `item.thinking` block
 * whenever interleaved segments are present.
 */
export function hasInterleavedThinkingTraceSteps(
  traceSteps?: readonly AssistantTraceStep[] | null,
): boolean {
  return Boolean(traceSteps?.some((s) => s.kind === "thinking"));
}

/**
 * Finds the ID of the latest non-errored assistant message that can own an active busy turn.
 * Matches Desktop/Mobile pending-tail semantics so completed history bubbles never flip live.
 */
export function findLatestPendingAssistantItemId(
  items: readonly AssistantItem[],
  busy: boolean,
): string | null {
  if (!busy || items.length === 0) return null;
  const last = items[items.length - 1]!;
  if (
    last.role === "assistant" &&
    !last.error &&
    !last.action &&
    !last.notice &&
    last.via !== "voice"
  ) {
    return last.id;
  }
  return null;
}

/**
 * Determines whether a given assistant chat item is currently in-flight (either explicitly
 * streaming from Relay or the latest pending assistant item while the turn is still busy).
 */
export function resolveIsAssistantTurnActive(
  item: Pick<AssistantItem, "role" | "streaming" | "error" | "action" | "notice" | "via">,
  opts?: { busy?: boolean; isLatestPendingAssistantItem?: boolean },
): boolean {
  if (
    item.role !== "assistant" ||
    item.error ||
    item.action ||
    item.notice ||
    item.via === "voice"
  ) {
    return false;
  }
  return Boolean(item.streaming) || Boolean(opts?.busy && opts?.isLatestPendingAssistantItem);
}

/**
 * Normalizes a live inter-step planning label; terse placeholders fall back to a clear
 * planning description so the user always sees what the assistant is doing between tool calls.
 */
export function normalizeLivePlanningLabel(busyLabel?: string | null): string {
  const clean = (busyLabel ?? "").trim();
  if (!clean || TERSE_PLANNING_LABELS.has(clean)) {
    return DEFAULT_LIVE_PLANNING_LABEL;
  }
  return describeAssistantBusyStatus(clean);
}

/**
 * Normalizes the calm live footer phase text shown in place of a static timestamp on active turns.
 */
export function normalizeLiveFooterLabel(busyLabel?: string | null): string {
  const clean = (busyLabel ?? "").trim();
  if (!clean || clean === "在想" || clean === "正在想") {
    return DEFAULT_LIVE_FOOTER_LABEL;
  }
  return describeAssistantBusyStatus(clean);
}

/**
 * Formats an active turn's elapsed time cleanly (`0s`, `12s`, `1m 05s`).
 */
export function formatLiveElapsedDuration(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}m ${secs}s`;
}

/**
 * Maps an assistant trace step's kind/title to a `CompactTraceViewport` tool name and category
 * so browser, shell, search, read, edit, and agent steps display exact semantic icons & verbs.
 */
export function inferAssistantStepToolMeta(
  rawTitle: string,
  rawKind?: string,
): { name: string; category: ToolCategory } {
  const kind = (rawKind ?? "").toLowerCase();
  const title = rawTitle.trim();
  if (
    kind !== "command" &&
    kind !== "search" &&
    /^(?:行动链快决策|执行行动链|行动链触发人工移交|等确认执行行动链|run_action_chain$|actionChain(?:\.run)?$)/i.test(title)
  ) {
    return { name: "run_action_chain", category: "other" };
  }
  if (kind !== "command" && kind !== "search" && /桌面操控|操作桌面|OpenCU|computer_act/i.test(title)) {
    return { name: "computer_act", category: "other" };
  }
  if (kind === "browser" || /浏览器|网页|页面|标签页|打开网页|点击元素|滚动页面|截取画面|视觉地标|校验画面|联网|web|fetch|http/i.test(title)) {
    return { name: "browser_act", category: "web" };
  }
  if (kind === "command" || /终端|命令|脚本|运行|执行|bash|exec|shell/i.test(title)) {
    return { name: "run_command", category: "run" };
  }
  if (kind === "search" || /搜|检索|查会话|查日志|回忆|recall/i.test(title)) {
    return { name: "search", category: "search" };
  }
  if (
    kind !== "command" &&
    kind !== "search" &&
    /^(?:拒绝未授权能力|权限拦截|拒绝能力|owner_authority_required)/i.test(title)
  ) {
    return { name: "capability_denied", category: "other" };
  }
  if (
    kind !== "command" &&
    kind !== "search" &&
    /(?:app_capabilities_(?:list|invoke)|collab_bot_(?:list|create|update|delete)|协作助理|主助理设置|软件与主助理设置|软件设置|插件与技能|未找到能力动作|等待操作审批)/i.test(title)
  ) {
    return { name: "app_capability", category: "other" };
  }
  if (kind === "read" || /读|查看|检查|列表|设备|在线|日程|提醒/i.test(title)) {
    return { name: "read_file", category: "read" };
  }
  if (kind === "edit" || /写|改|编辑|创建|添加任务|记下|记忆|更新/i.test(title)) {
    return { name: "edit_file", category: "edit" };
  }
  if (/Agent|智能体|传话|发送给|派发|子任务/i.test(title)) {
    return { name: "subagent", category: "agent" };
  }
  return { name: "tool", category: "other" };
}

export interface BuildAssistantActivityGroupOptions {
  isTurnActive: boolean;
  busyLabel?: string | null;
  startedAt?: number;
  formatStep?: (raw: string) => string;
}

/**
 * Pure adapter mapping an Assistant chat item's live `thinking`, `traceSteps` / `steps`,
 * `isTurnActive`, and `busyLabel` into a `CompactTraceViewport` stream `ActivityGroupRow`.
 *
 * Guarantees:
 * 1. During active execution (including inter-step planning gaps where all prior tool steps are
 *    `done` and the next LLM round is planning), `running` is `true`, a live tail planning
 *    thinking entry is appended when no tool is currently running, and `hasFollowingAssistant`
 *    stays `false` so the 276px compact trace viewport remains open and auto-following.
 * 2. Once `isTurnActive` flips `false`, the adapter omits the tail planning entry, marks
 *    `hasFollowingAssistant: true` (when final text or error settled) so the viewport collapses
 *    smoothly, and supplies a clean settled `headline` + duration span (`ts` -> `endTs`).
 */
export function buildAssistantActivityGroupRow(
  item: AssistantItem,
  opts: BuildAssistantActivityGroupOptions,
): ActivityGroupRow {
  const formatStep = opts.formatStep ?? ((raw: string) => raw.trim());
  const traceSteps = item.traceSteps ?? [];
  const legacySteps = item.steps ?? [];
  const hasStructured = traceSteps.length > 0;
  const totalToolDurationsMs = traceSteps.reduce(
    (acc, s) => acc + (typeof s.durationMs === "number" && Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : 0),
    0,
  );

  const rawEndTs = typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts > 0 ? item.ts : Date.now();
  const baseStartTs =
    typeof opts.startedAt === "number" && Number.isFinite(opts.startedAt) && opts.startedAt > 0
      ? Math.min(opts.startedAt, rawEndTs)
      : totalToolDurationsMs > 0
        ? Math.max(1, rawEndTs - totalToolDurationsMs)
        : rawEndTs;
  const endTs = Math.max(baseStartTs, rawEndTs);

  const tools: ToolStep[] = [];
  const entries: TurnEntry[] = [];
  const thoughts: string[] = [];
  const notes: Array<{ summary: string; text: string }> = [];

  const cleanThinking = item.thinking?.trim() ?? "";
  const hasInterleavedThinking = hasInterleavedThinkingTraceSteps(traceSteps);
  const runningTraceStep = traceSteps.find((s) => s.status === "running") ?? null;

  // Keep the legacy top thinking entry ONLY when traceSteps does not already carry
  // chronological interleaved thinking segments (e.g., historical turns or pure-thinking turns).
  if (cleanThinking && !hasInterleavedThinking) {
    thoughts.push(cleanThinking);
    entries.push({
      kind: "thinking",
      id: `${item.id}-thinking`,
      text: cleanThinking,
      ts: baseStartTs,
      streaming: Boolean(
        item.thinkingStreaming || (opts.isTurnActive && !runningTraceStep && !hasStructured && legacySteps.length === 0),
      ),
    });
  }

  let runningStep: ToolStep | undefined;
  let runningThinkingStep: AssistantTraceStep | undefined;
  let failedCount = 0;

  if (hasStructured) {
    let cursorTs = baseStartTs;
    for (let idx = 0; idx < traceSteps.length; idx += 1) {
      const st = traceSteps[idx]!;
      const stepDuration = typeof st.durationMs === "number" && st.durationMs > 0 ? st.durationMs : 0;
      const stepTs =
        typeof st.startedAt === "number" && Number.isFinite(st.startedAt) && st.startedAt > 0
          ? st.startedAt
          : cursorTs;
      cursorTs = Math.max(cursorTs, stepTs) + stepDuration;

      if (st.kind === "thinking") {
        const rawBody = (st.content ?? st.detail ?? "").trim();
        const rawTitle = formatStep(st.title);
        const thinkingText =
          rawBody ||
          (rawTitle && rawTitle !== "思考过程" && rawTitle !== "思考中…" && rawTitle !== "思考" ? rawTitle : "");
        const isRunningThinking = st.status === "running";
        const stepId = st.id || `${item.id}-thinking-${idx}`;
        if (thinkingText) thoughts.push(thinkingText);
        entries.push({
          kind: "thinking",
          id: stepId,
          text: thinkingText,
          ts: stepTs,
          streaming: isRunningThinking,
        });
        if (isRunningThinking) runningThinkingStep = st;
        continue;
      }

      if (st.kind === "note") {
        const summary = formatStep(st.title) || "状态更新";
        const detail = (st.detail ?? st.content ?? "").trim();
        const text = detail && detail !== summary ? `${summary}\n${detail}` : summary;
        const stepId = st.id || `${item.id}-note-${idx}`;
        notes.push({ summary, text });
        entries.push({
          kind: "note",
          id: stepId,
          summary,
          text,
          ts: stepTs,
        });
        continue;
      }

      const label = liveStepTitle(st, formatStep);
      const meta = inferAssistantStepToolMeta(label, st.kind);
      const isRunning = st.status === "running";
      const isError = st.status === "error";
      if (isError) failedCount += 1;
      const stepId = st.id || `${item.id}-step-${idx}`;
      const toolStep: ToolStep = {
        id: stepId,
        callId: stepId,
        name: meta.name,
        category: meta.category,
        summary: label,
        input: st.detail ?? "",
        result: isRunning
          ? undefined
          : {
              kind: "tool_result",
              id: `${stepId}-res`,
              session: "assistant",
              call_id: stepId,
              name: meta.name,
              output: st.detail || (stepDuration > 0 ? `耗时 ${stepDuration}ms` : "已完成"),
              is_error: isError,
              ts: stepTs + stepDuration,
            },
        ts: stepTs,
        running: isRunning,
        isError,
      };
      tools.push(toolStep);
      entries.push({ kind: "tool", id: toolStep.id, step: toolStep, ts: stepTs });
      if (isRunning) runningStep = toolStep;
    }
  } else {
    for (let idx = 0; idx < legacySteps.length; idx += 1) {
      const raw = legacySteps[idx]!;
      const label = formatStep(raw);
      const meta = inferAssistantStepToolMeta(label);
      const legacyId = `${item.id}-legacy-${idx}`;
      const toolStep: ToolStep = {
        id: legacyId,
        callId: legacyId,
        name: meta.name,
        category: meta.category,
        summary: label,
        input: "",
        result: {
          kind: "tool_result",
          id: `${legacyId}-res`,
          session: "assistant",
          call_id: legacyId,
          name: meta.name,
          output: "已完成",
          is_error: false,
          ts: endTs,
        },
        ts: baseStartTs,
        running: false,
        isError: false,
      };
      tools.push(toolStep);
      entries.push({ kind: "tool", id: toolStep.id, step: toolStep, ts: baseStartTs });
    }
  }

  const planningLabel = normalizeLivePlanningLabel(opts.busyLabel);
  const isPlanningGap = Boolean(opts.isTurnActive && !runningStep && !runningThinkingStep && tools.length > 0);
  if (isPlanningGap) {
    thoughts.push(planningLabel);
    entries.push({
      kind: "thinking",
      id: `${item.id}-planning-next`,
      text: planningLabel,
      ts: endTs,
      streaming: true,
    });
  }

  const seriesMap = new Map<
    string,
    { name: string; category: ToolCategory; count: number; running: boolean; error: boolean }
  >();
  for (const t of tools) {
    const prev = seriesMap.get(t.name);
    if (prev) {
      prev.count += 1;
      if (t.running) prev.running = true;
      if (t.isError) prev.error = true;
    } else {
      seriesMap.set(t.name, {
        name: t.name,
        category: t.category,
        count: 1,
        running: Boolean(t.running),
        error: Boolean(t.isError),
      });
    }
  }

  const settledCount = tools.length;
  const latestNote = notes.length > 0 ? notes[notes.length - 1] : undefined;
  const headline = opts.isTurnActive
    ? runningStep
      ? `正在执行第 ${settledCount} 步`
      : settledCount > 0
        ? `已调用工具，正在思考下一步`
        : thoughts.length === 0 && latestNote
          ? latestNote.summary
          : "正在深度思考与规划"
    : settledCount > 0
      ? `已执行 ${settledCount} 个步骤`
      : thoughts.length === 0 && latestNote
        ? latestNote.summary
        : "已完成深度思考";

  const detailLine = opts.isTurnActive
    ? runningStep
      ? runningStep.summary
      : runningThinkingStep
        ? (runningThinkingStep.detail ?? runningThinkingStep.content ?? planningLabel).trim() || planningLabel
        : planningLabel
    : tools.length > 0
      ? tools[tools.length - 1]!.summary
      : (thoughts[thoughts.length - 1] ?? cleanThinking) || latestNote?.summary || "";

  const hasFollowingAssistant = !opts.isTurnActive && Boolean(item.text?.trim() || item.error);

  return {
    kind: "activity_group",
    id: `asst-trace-${item.id}`,
    ts: baseStartTs,
    endTs,
    tools,
    thoughts,
    notes,
    entries,
    latestThought: thoughts.length > 0 ? thoughts[thoughts.length - 1] : undefined,
    running: Boolean(opts.isTurnActive || runningStep || runningThinkingStep),
    streamingThinking: Boolean(item.thinkingStreaming || runningThinkingStep || isPlanningGap),
    failedCount,
    headline,
    detailLine,
    activeStep: runningStep,
    series: [...seriesMap.values()],
    defaultOpen: Boolean(opts.isTurnActive || runningStep || runningThinkingStep),
    hasFollowingAssistant,
  };
}

export interface AssistantExecChainResolvedState {
  hasStructured: boolean;
  totalCount: number;
  runningStep: AssistantTraceStep | null;
  /** True whenever either a tool step is actively running OR the overall turn is still in-flight. */
  isLive: boolean;
  /** True during the inter-step LLM planning gap (turn active, all prior steps finished, next step not yet started). */
  isPlanningGap: boolean;
  /** Whether the step list is expanded (defaults open while live, collapses cleanly when done unless user toggled). */
  open: boolean;
  title: string;
  preview: string;
  showTailPlanningStep: boolean;
  tailPlanningLabel: string;
}

/**
 * Pure presentation state machine for execution chain summaries (shared with tests & helpers).
 * Guarantees past-tense `已执行 N 个步骤` is NEVER shown while `isTurnActive === true`.
 */
export function resolveAssistantExecChainState(params: {
  steps: readonly string[];
  traceSteps?: readonly AssistantTraceStep[];
  isTurnActive: boolean;
  busyLabel?: string | null;
  userToggled: boolean | null;
  formatStep: (raw: string) => string;
  summarizeSteps: (labels: readonly string[]) => string;
}): AssistantExecChainResolvedState {
  const hasStructured = Boolean(params.traceSteps && params.traceSteps.length > 0);
  const totalCount = hasStructured ? params.traceSteps!.length : params.steps.length;
  const runningStep = params.traceSteps?.find((s) => s.status === "running") ?? null;
  const isLive = Boolean(runningStep || params.isTurnActive);
  const isPlanningGap = Boolean(params.isTurnActive && !runningStep);
  const open = params.userToggled !== null ? params.userToggled : isLive;

  const normalizedLabels = hasStructured
    ? params.traceSteps!.map((s) => params.formatStep(s.title))
    : params.steps;

  if (runningStep) {
    return {
      hasStructured,
      totalCount,
      runningStep,
      isLive: true,
      isPlanningGap: false,
      open,
      title: `正在执行第 ${totalCount} 步`,
      preview: liveStepTitle(runningStep, params.formatStep),
      showTailPlanningStep: false,
      tailPlanningLabel: "",
    };
  }

  if (params.isTurnActive) {
    const planningLabel = normalizeLivePlanningLabel(params.busyLabel);
    return {
      hasStructured,
      totalCount,
      runningStep: null,
      isLive: true,
      isPlanningGap: true,
      open,
      title: `正在执行（已完成 ${totalCount} 步）`,
      preview: planningLabel,
      showTailPlanningStep: true,
      tailPlanningLabel: planningLabel,
    };
  }

  return {
    hasStructured,
    totalCount,
    runningStep: null,
    isLive: false,
    isPlanningGap: false,
    open,
    title: `已执行 ${totalCount} 个步骤`,
    preview: params.summarizeSteps(normalizedLabels),
    showTailPlanningStep: false,
    tailPlanningLabel: "",
  };
}

export const GENERIC_LIVE_PLANNING_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "正在分析结果，规划下一步…",
  "正在分析结果并规划下一步…",
  "正在分析结果，规划下一步",
  "正在分析结果并规划下一步",
  "正在思考并执行…",
  "正在思考并执行",
  "正在思考…",
  "正在思考",
  "思考中…",
  "思考中",
]);

/** True when an entry is a synthetic inter-step planning placeholder (`*-planning-next`). */
export function isSyntheticPlanningTraceEntry(
  entry: Pick<ClassifiedTraceEntry, "id" | "kind">,
): boolean {
  return entry.kind === "thinking" && entry.id.endsWith("-planning-next");
}

/** True when a snippet string is a generic inter-step planning filler rather than concrete reasoning. */
export function isGenericPlanningPlaceholder(text?: string | null): boolean {
  const clean = (text ?? "").trim();
  return clean.length > 0 && GENERIC_LIVE_PLANNING_PLACEHOLDERS.has(clean);
}

export interface CompactStreamPresentation {
  /** Concrete timeline steps rendered inside the rail (synthetic inter-step placeholder omitted when real steps exist). */
  visibleEntries: ClassifiedTraceEntry[];
  /** Filtered synthetic planning placeholder text kept for header tooltip accessibility. */
  suppressedPlanningNote: string;
  /** Optional header snippet (omitted when redundant with lead text, generic planning filler, or visible open step). */
  headerSnippet: string;
}

/**
 * Single-source presentation selector guaranteeing zero duplicate live status rows and zero
 * repeated planning placeholders between header and expanded step rail.
 */
export function resolveCompactStreamPresentation(params: {
  classified: readonly ClassifiedTraceEntry[];
  header: DeepSeekHeaderSummary;
  open: boolean;
}): CompactStreamPresentation {
  const realEntries: ClassifiedTraceEntry[] = [];
  let suppressedPlanningNote = "";
  for (const item of params.classified) {
    if (isSyntheticPlanningTraceEntry(item)) {
      if (item.summary) suppressedPlanningNote = item.summary;
      continue;
    }
    realEntries.push(item);
  }
  const hasReal = realEntries.length > 0;
  const visibleEntries = hasReal ? realEntries : [...params.classified];
  if (!hasReal) suppressedPlanningNote = "";

  const lead = params.header.leadText.trim();
  const rawSnippet = params.header.snippet.trim();
  const lastVisible = visibleEntries[visibleEntries.length - 1];
  const duplicatesVisibleStep = Boolean(
    params.open &&
      rawSnippet &&
      (rawSnippet === (lastVisible?.summary ?? "").trim() ||
        visibleEntries.some((v) => v.running && v.summary.trim() === rawSnippet)),
  );
  const redundant = Boolean(
    !rawSnippet ||
      rawSnippet === lead ||
      lead === `正在${rawSnippet}` ||
      isGenericPlanningPlaceholder(rawSnippet),
  );
  return {
    visibleEntries,
    suppressedPlanningNote,
    headerSnippet: redundant || duplicatesVisibleStep ? "" : rawSnippet,
  };
}
