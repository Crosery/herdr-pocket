import { useSyncExternalStore } from "react";
import {
  extractInlineEditDiff,
  toolInputFilePath,
  type ChatRow,
  type ToolCategory,
  type ToolStep,
  type TurnEntry,
} from "./chatFold";

export type CompactTraceStyle = "deepseek" | "t3" | "detailed";

export const DEFAULT_COMPACT_TRACE_STYLE: CompactTraceStyle = "deepseek";
export const COMPACT_TRACE_STYLE_STORAGE_KEY = "herdr-pocket-compact-trace-style-v1";

export const COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX = 276;
export const COMPACT_TRACE_AUTO_FOLLOW_THRESHOLD_PX = 24;
export const COMPACT_TRACE_ELAPSED_TICK_MS = 1000;
export const COMPACT_TRACE_SNIPPET_MAX_CHARS = 96;
export const COMPACT_TRACE_MAX_T3_FILE_PILLS = 3;

export interface CompactTraceStyleOption {
  value: CompactTraceStyle;
  label: string;
  shortLabel: string;
  note: string;
}

export const COMPACT_TRACE_STYLE_OPTIONS: readonly CompactTraceStyleOption[] = Object.freeze([
  {
    value: "deepseek",
    label: "DeepSeek 精简流",
    shortLabel: "DS 流",
    note: "固定高度可滚动步骤流 + 顶部实时摘要与底部阶段计时",
  },
  {
    value: "t3",
    label: "T3 极简轨",
    shortLabel: "T3 轨",
    note: "极简单行状态条 + 文件变更胶囊，点击展开分步卡片",
  },
  {
    value: "detailed",
    label: "完整展开",
    shortLabel: "完整",
    note: "保留原有完整分组折叠与逐条展开视图",
  },
]);

export function normalizeCompactTraceStyle(raw: unknown): CompactTraceStyle {
  if (raw === "deepseek" || raw === "t3" || raw === "detailed") return raw;
  return DEFAULT_COMPACT_TRACE_STYLE;
}

type HarmonyPrefBridge = {
  PocketHarmony?: {
    getPref?: (key: string) => string | null | undefined;
    setPref?: (key: string, value: string) => void;
  };
};

function readPersistedStyle(): CompactTraceStyle {
  try {
    const bridge = typeof window !== "undefined" ? (window as unknown as HarmonyPrefBridge).PocketHarmony : undefined;
    const fromHarmony = bridge?.getPref?.(COMPACT_TRACE_STYLE_STORAGE_KEY);
    if (fromHarmony) return normalizeCompactTraceStyle(fromHarmony);
    if (typeof localStorage !== "undefined") {
      const fromLocal = localStorage.getItem(COMPACT_TRACE_STYLE_STORAGE_KEY);
      if (fromLocal) return normalizeCompactTraceStyle(fromLocal);
    }
  } catch {
    // storage unavailable (SSR / restricted context)
  }
  return DEFAULT_COMPACT_TRACE_STYLE;
}

function persistStyle(next: CompactTraceStyle): void {
  try {
    const bridge = typeof window !== "undefined" ? (window as unknown as HarmonyPrefBridge).PocketHarmony : undefined;
    bridge?.setPref?.(COMPACT_TRACE_STYLE_STORAGE_KEY, next);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COMPACT_TRACE_STYLE_STORAGE_KEY, next);
    }
  } catch {
    // ignore persistence errors in private/SSR contexts
  }
}

let currentStyle: CompactTraceStyle = readPersistedStyle();
const listeners = new Set<() => void>();

export function getCompactTraceStyle(): CompactTraceStyle {
  return currentStyle;
}

export function setCompactTraceStyle(next: CompactTraceStyle): void {
  const normalized = normalizeCompactTraceStyle(next);
  if (normalized === currentStyle) return;
  currentStyle = normalized;
  persistStyle(normalized);
  for (const listener of listeners) listener();
}

export function resetCompactTraceStyleForTest(style: CompactTraceStyle = DEFAULT_COMPACT_TRACE_STYLE): void {
  currentStyle = normalizeCompactTraceStyle(style);
  for (const listener of listeners) listener();
}

export function subscribeCompactTraceStyle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCompactTraceStyle(): CompactTraceStyle {
  return useSyncExternalStore(subscribeCompactTraceStyle, getCompactTraceStyle, getCompactTraceStyle);
}

// ---------------------------------------------------------------------------
// Trace step classification, DeepSeek header/footer synthesis, and T3 pills
// ---------------------------------------------------------------------------

export type TraceActionIconKind =
  | "shell"
  | "thinking"
  | "read"
  | "edit"
  | "search"
  | "cancel"
  | "web"
  | "subagent"
  | "tool"
  | "note";

export interface ClassifiedTraceEntry {
  id: string;
  kind: TurnEntry["kind"];
  iconKind: TraceActionIconKind;
  verb: string;
  summary: string;
  running: boolean;
  isError: boolean;
  ts: number;
}

const CANCEL_TOOL_NAME_RE = /(?:cancel|kill|stop|abort|terminate|manage_task)/i;
const SHELL_TOOL_NAME_RE = /(?:^|[_-])(?:bash|shell|exec|run_command|command|terminal|cmd|sh|zsh|powershell)(?:$|[_-])/i;
const READ_TOOL_NAME_RE = /(?:^|[_-])(?:read|view|cat|open|inspect|list_dir|ls|stat)(?:$|[_-])/i;
const EDIT_TOOL_NAME_RE = /(?:^|[_-])(?:edit|write|patch|replace|multi_replace|create_file|save|apply)(?:$|[_-])/i;
const SEARCH_TOOL_NAME_RE = /(?:^|[_-])(?:grep|find|glob|search|ripgrep|rg|locate|symbol)(?:$|[_-])/i;
const WEB_TOOL_NAME_RE = /(?:^|[_-])(?:web|fetch|http|curl|browser|search_web|read_url)(?:$|[_-])/i;
const SUBAGENT_TOOL_NAME_RE = /(?:^|[_-])(?:subagent|agent|swarm|spawn|delegate|invoke_subagent)(?:$|[_-])/i;

function truncateInline(raw: string, maxChars = COMPACT_TRACE_SNIPPET_MAX_CHARS): string {
  const singleLine = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .find((line) => line.length > 0);
  const compact = (singleLine ?? raw).replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

function looksLikeCancelTaskTool(step: ToolStep): boolean {
  const name = step.name.trim();
  if (/(?:cancel|kill|stop|abort|terminate)/i.test(name)) return true;
  if (/manage_task/i.test(name)) {
    const rawInput = typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? "");
    if (/"action"\s*:\s*"kill"/i.test(rawInput) || /cancel|kill/i.test(step.summary)) return true;
  }
  return false;
}

function mapCategoryToIconAndVerb(cat: ToolCategory): { iconKind: TraceActionIconKind; verb: string } {
  switch (cat) {
    case "run":
      return { iconKind: "shell", verb: "运行命令" };
    case "read":
      return { iconKind: "read", verb: "读取文件" };
    case "edit":
      return { iconKind: "edit", verb: "编辑文件" };
    case "search":
      return { iconKind: "search", verb: "搜索代码" };
    case "web":
      return { iconKind: "web", verb: "查阅网页" };
    case "agent":
      return { iconKind: "subagent", verb: "调度子任务" };
    default:
      return { iconKind: "tool", verb: "调用工具" };
  }
}

export function classifyToolStepAction(step: ToolStep): { iconKind: TraceActionIconKind; verb: string } {
  if (looksLikeCancelTaskTool(step)) {
    return { iconKind: "cancel", verb: "取消后台任务" };
  }
  const name = step.name.trim();
  if (SHELL_TOOL_NAME_RE.test(name)) return { iconKind: "shell", verb: "运行命令" };
  if (EDIT_TOOL_NAME_RE.test(name)) return { iconKind: "edit", verb: "编辑文件" };
  if (READ_TOOL_NAME_RE.test(name)) return { iconKind: "read", verb: "读取文件" };
  if (SEARCH_TOOL_NAME_RE.test(name)) return { iconKind: "search", verb: "搜索代码" };
  if (WEB_TOOL_NAME_RE.test(name)) return { iconKind: "web", verb: "查阅网页" };
  if (SUBAGENT_TOOL_NAME_RE.test(name)) return { iconKind: "subagent", verb: "调度子任务" };
  if (CANCEL_TOOL_NAME_RE.test(name)) return { iconKind: "cancel", verb: "取消后台任务" };
  return mapCategoryToIconAndVerb(step.category);
}

export function classifyTraceEntry(entry: TurnEntry): ClassifiedTraceEntry {
  if (entry.kind === "thinking") {
    return {
      id: entry.id,
      kind: "thinking",
      iconKind: "thinking",
      verb: "思考",
      summary: truncateInline(entry.text) || "分析上下文与下一步计划",
      running: Boolean(entry.streaming),
      isError: false,
      ts: entry.ts,
    };
  }
  if (entry.kind === "note") {
    return {
      id: entry.id,
      kind: "note",
      iconKind: "note",
      verb: "记录",
      summary: truncateInline(entry.summary || entry.text) || "系统状态更新",
      running: false,
      isError: false,
      ts: entry.ts,
    };
  }
  const { iconKind, verb } = classifyToolStepAction(entry.step);
  const rawSummary = entry.step.summary || toolInputFilePath(entry.step.input) || entry.step.name;
  return {
    id: entry.id,
    kind: "tool",
    iconKind,
    verb,
    summary: truncateInline(rawSummary),
    running: Boolean(entry.step.running),
    isError: Boolean(entry.step.isError),
    ts: entry.ts,
  };
}

export function formatCompactDuration(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  if (safeSec < 60) return `${Math.max(1, safeSec)} 秒`;
  const mins = Math.floor(safeSec / 60);
  const remSec = safeSec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins} 分 ${remSec} 秒` : `${mins} 分`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} 时 ${remMin} 分` : `${hrs} 时`;
}

export type ActivityGroupRow = Extract<ChatRow, { kind: "activity_group" }>;

export interface DeepSeekHeaderSummary {
  leadText: string;
  snippet: string;
}

export function buildDeepSeekHeaderSummary(
  row: ActivityGroupRow,
  classified: readonly ClassifiedTraceEntry[],
  groupActive: boolean,
): DeepSeekHeaderSummary {
  const hasShell = classified.some((c) => c.iconKind === "shell");
  const hasOtherTool = classified.some(
    (c) => c.kind === "tool" && c.iconKind !== "shell",
  );
  const hasAnyTool = row.tools.length > 0 || classified.some((c) => c.kind === "tool");
  const lastEntry = classified.length > 0 ? classified[classified.length - 1] : undefined;

  let leadText: string;
  if (groupActive) {
    if (row.activeStep) {
      const activeAction = classifyToolStepAction(row.activeStep);
      leadText = `正在${activeAction.verb}`;
    } else if (hasShell && hasOtherTool) {
      leadText = "执行了命令并已调用工具，正在思考下一步";
    } else if (hasShell) {
      leadText = "执行了命令，正在思考下一步";
    } else if (hasAnyTool) {
      leadText = "已调用工具，正在思考下一步";
    } else {
      leadText = "正在深度思考与规划";
    }
  } else {
    if (hasShell && hasOtherTool) {
      leadText = "已执行命令并调用工具";
    } else if (hasShell) {
      leadText = "已执行命令并完成推演";
    } else if (hasAnyTool) {
      leadText = row.headline || `已调用 ${row.tools.length} 个工具`;
    } else {
      leadText = "已完成深度思考";
    }
  }

  const latestThoughtSnippet = row.latestThought ? truncateInline(row.latestThought) : "";
  const snippet = row.activeStep
    ? truncateInline(row.activeStep.summary || row.activeStep.name)
    : lastEntry?.kind === "thinking"
      ? lastEntry.summary
      : latestThoughtSnippet || lastEntry?.summary || truncateInline(row.detailLine || "");

  return { leadText, snippet };
}

export interface DeepSeekFooterPhase {
  text: string;
  phaseKind: "thinking" | "shell" | "read" | "edit" | "tool" | "done" | "error";
}

export function buildDeepSeekFooterPhase(
  row: ActivityGroupRow,
  groupActive: boolean,
  elapsedSeconds: number,
): DeepSeekFooterPhase {
  const stepCount = Math.max(row.entries.length, row.tools.length + row.thoughts.length);

  if (groupActive) {
    const dur = formatCompactDuration(Math.max(1, elapsedSeconds));
    if (row.activeStep) {
      const action = classifyToolStepAction(row.activeStep);
      if (action.iconKind === "shell") return { phaseKind: "shell", text: `执行命令中，用时 ${dur} …` };
      if (action.iconKind === "edit") return { phaseKind: "edit", text: `修改代码中，用时 ${dur} …` };
      if (action.iconKind === "read" || action.iconKind === "search" || action.iconKind === "web") {
        return { phaseKind: "read", text: `检索分析中，用时 ${dur} …` };
      }
      return { phaseKind: "tool", text: `调用工具中，用时 ${dur} …` };
    }
    return { phaseKind: "thinking", text: `深度推演中，用时 ${dur} …` };
  }

  const settledSeconds =
    row.endTs > 0 && row.ts > 0 && row.endTs > row.ts ? Math.round((row.endTs - row.ts) / 1000) : 0;
  const durPart = settledSeconds >= 1 ? ` · 用时 ${formatCompactDuration(settledSeconds)}` : "";
  const errPart = row.failedCount > 0 ? ` · ${row.failedCount} 处异常` : "";
  return {
    phaseKind: row.failedCount > 0 ? "error" : "done",
    text: `已完成，共 ${Math.max(1, stepCount)} 步${durPart}${errPart}`,
  };
}

export interface T3FileDiffPill {
  fileName: string;
  fullPath: string;
  added: number;
  removed: number;
  edited: boolean;
}

function fileBasename(rawPath: string): string {
  const clean = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function countStepLineDiff(step: ToolStep): { added: number; removed: number } {
  const diff = extractInlineEditDiff(step);
  if (diff.length > 0) {
    let added = 0;
    let removed = 0;
    for (const line of diff) {
      if (line.kind === "add") added += 1;
      else if (line.kind === "del") removed += 1;
    }
    return { added, removed };
  }
  const raw =
    typeof step.input === "string"
      ? (() => {
          try {
            return JSON.parse(step.input) as Record<string, unknown>;
          } catch {
            return null;
          }
        })()
      : step.input && typeof step.input === "object"
        ? (step.input as Record<string, unknown>)
        : null;
  if (!raw) return { added: 0, removed: 0 };

  let added = 0;
  let removed = 0;
  const countPair = (oldText: unknown, newText: unknown) => {
    if (typeof oldText === "string" && oldText.length > 0) removed += oldText.split(/\r?\n/).length;
    if (typeof newText === "string" && newText.length > 0) added += newText.split(/\r?\n/).length;
  };
  if (typeof raw.Target === "string" || typeof raw.Replacement === "string") {
    countPair(raw.Target, raw.Replacement);
  }
  if (Array.isArray(raw.Edits)) {
    for (const item of raw.Edits) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        countPair(rec.Target, rec.Replacement);
      }
    }
  }
  if (typeof raw.Content === "string" && raw.Content.length > 0 && added === 0 && removed === 0) {
    added += raw.Content.split(/\r?\n/).length;
  }
  return { added, removed };
}

export function extractT3FileDiffPills(tools: readonly ToolStep[]): T3FileDiffPill[] {
  const byPath = new Map<string, T3FileDiffPill>();
  for (const step of tools) {
    if (step.category !== "edit" && step.category !== "read") continue;
    const rawPath = toolInputFilePath(step.input) || "";
    if (!rawPath) continue;
    const { added, removed } = step.category === "edit" ? countStepLineDiff(step) : { added: 0, removed: 0 };
    const existing = byPath.get(rawPath);
    if (existing) {
      existing.added += added;
      existing.removed += removed;
      if (step.category === "edit") existing.edited = true;
    } else {
      byPath.set(rawPath, {
        fileName: fileBasename(rawPath),
        fullPath: rawPath,
        added,
        removed,
        edited: step.category === "edit",
      });
    }
  }
  const all = [...byPath.values()];
  // Prefer edited files with diff stats first, then read files
  all.sort((a, b) => Number(b.edited) - Number(a.edited) || (b.added + b.removed) - (a.added + a.removed));
  return all.slice(0, COMPACT_TRACE_MAX_T3_FILE_PILLS);
}

/**
 * Smart auto-follow scroll detector: returns true when viewport is near the bottom so new streamed
 * steps smoothly auto-follow without ever hijacking the user when they scroll up to inspect earlier steps.
 */
export function shouldAutoFollowTraceScroll(metrics: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  const remaining = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return remaining <= COMPACT_TRACE_AUTO_FOLLOW_THRESHOLD_PX;
}

/**
 * Zero-background-CPU timer gate: elapsed timer only ticks while the trace is actively running
 * AND the tab/pane/window is actually visible and focused.
 */
export function shouldTickTraceElapsed(input: {
  groupActive: boolean;
  isVisible: boolean;
  documentHidden: boolean;
  windowFocused: boolean;
}): boolean {
  if (!input.groupActive) return false;
  if (!input.isVisible) return false;
  if (input.documentHidden) return false;
  if (!input.windowFocused) return false;
  return true;
}
