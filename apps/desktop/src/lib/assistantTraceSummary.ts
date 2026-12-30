/**
 * Quiet single-line execution trace summary & mode resolver for the assistant stage.
 *
 * Replaces verbose multi-clause settled summaries and auto-expanded raw English
 * thinking/shell walls with a calm single-line progress capsule (`正在... · 22 秒`)
 * while running and a concise 1-line summary + up to 2 key file pills when settled.
 */

import {
  classifyTraceEntry,
  extractT3FileDiffPills,
  formatCompactDuration,
  type ActivityGroupRow,
  type ClassifiedTraceEntry,
  type CompactTraceStyle,
  type T3FileDiffPill,
} from "./compactTraceMode";

/** Maximum file-change pills surfaced inline on a quiet single-line trace bar. */
export const ASSISTANT_QUIET_MAX_FILE_PILLS = 2;
/** Maximum characters kept for a live status detail in the quiet single-line capsule. */
export const ASSISTANT_QUIET_LIVE_SNIPPET_MAX_CHARS = 28;

export type AssistantEffectiveTraceMode = "deepseek" | "t3";

/**
 * Resolves the effective `CompactTraceViewport` rendering mode for an assistant trace.
 * - Explicit user choice `"deepseek"` (`精简流`) or `"t3"` (`极简`) is always honored.
 * - When the user has not switched away from `"detailed"` (`完整`), assistant stages
 *   with `quietDefault: true` collapse to the calm single-line `"t3"` capsule.
 */
export function resolveAssistantTraceRenderMode(
  userStyle: CompactTraceStyle,
  opts?: { quietDefault?: boolean },
): AssistantEffectiveTraceMode {
  if (userStyle === "t3") return "t3";
  if (userStyle === "deepseek") return "deepseek";
  return opts?.quietDefault ? "t3" : "deepseek";
}

function mapActionToCalmLivePhrase(verb: string): string {
  switch (verb) {
    case "运行命令":
      return "正在检查运行状态";
    case "读取文件":
      return "正在查看文件内容";
    case "编辑文件":
      return "正在修改文件";
    case "搜索代码":
      return "正在检索相关代码";
    case "联网搜索":
      return "正在联网查找资料";
    case "查阅网页":
    case "打开网页":
    case "读取页面":
      return "正在查阅网页信息";
    case "截取画面":
    case "校验画面":
      return "正在确认页面画面";
    case "点击元素":
    case "滚动页面":
    case "输入文字":
    case "发送按键":
    case "等待页面就绪":
    case "批量操作":
      return "正在操作浏览器页面";
    case "操控桌面":
    case "行动链执行":
      return "正在处理桌面操作";
    case "调度子任务":
      return "正在协同处理子任务";
    case "查阅记忆":
      return "正在回忆相关信息";
    case "处理日程":
      return "正在整理日程与提醒";
    case "伙伴协作":
      return "正在与协作伙伴同步";
    default:
      return verb ? `正在${verb}` : "正在处理中";
  }
}

/**
 * Builds ONE calm Chinese status sentence for an in-flight assistant execution trace,
 * shielding the main chat feed from raw English reasoning dumps or long shell commands.
 */
export function buildQuietAssistantLiveSummary(
  row: ActivityGroupRow,
  classified: readonly ClassifiedTraceEntry[],
  elapsedSeconds: number,
): { label: string; durationLabel: string; line: string } {
  const durationLabel = formatCompactDuration(Math.max(1, elapsedSeconds));
  const activeEntry = row.activeStep
    ? classifyTraceEntry({
        kind: "tool",
        id: row.activeStep.id,
        step: row.activeStep,
        ts: row.activeStep.ts,
      })
    : [...classified].reverse().find((c) => c.running && c.kind === "tool") ?? null;

  let label: string;
  if (activeEntry) {
    label = mapActionToCalmLivePhrase(activeEntry.verb);
  } else if (row.tools.length > 0) {
    label = "正在整理结果并规划下一步";
  } else {
    label = "正在思考中";
  }

  return {
    label,
    durationLabel,
    line: `${label} · ${durationLabel}`,
  };
}

export interface QuietAssistantSettledSummary {
  /** Concise 1-line summary (`已完成` / `执行遇到问题` / `已思考`). */
  lead: string;
  /** Total step count across tools/thoughts/notes. */
  stepCount: number;
  /** Formatted duration string, empty if sub-second/unknown. */
  durationLabel: string;
  /** Single-line summary combining status, step count, and elapsed time. */
  line: string;
  /** Up to `ASSISTANT_QUIET_MAX_FILE_PILLS` (1–2) key changed/read file pills. */
  filePills: T3FileDiffPill[];
}

/**
 * Compresses a completed assistant execution trace into ONE calm summary line
 * (e.g. `已完成 · 105 步 · 6 分 16 秒`) plus at most 1–2 key file-change pills,
 * replacing multi-clause statistics chains.
 */
export function buildQuietAssistantSettledSummary(
  row: ActivityGroupRow,
  elapsedSeconds: number,
): QuietAssistantSettledSummary {
  const stepCount = Math.max(
    1,
    row.entries?.length ?? 0,
    (row.tools?.length ?? 0) + (row.thoughts?.length ?? 0) + (row.notes?.length ?? 0),
  );
  const measuredSec =
    elapsedSeconds >= 1
      ? Math.round(elapsedSeconds)
      : row.endTs > 0 && row.ts > 0 && row.endTs > row.ts
        ? Math.round((row.endTs - row.ts) / 1000)
        : 0;
  const durationLabel = measuredSec >= 1 ? formatCompactDuration(measuredSec) : "";
  const lead =
    row.failedCount > 0
      ? "执行遇到问题"
      : row.tools.length > 0
        ? "已完成"
        : "已思考";

  const parts = [lead];
  if (row.tools.length > 0 || stepCount > 1) {
    parts.push(`${stepCount} 步`);
  }
  if (durationLabel) {
    parts.push(durationLabel);
  }
  if (row.failedCount > 0) {
    parts.push(`${row.failedCount} 处异常`);
  }

  const filePills = extractT3FileDiffPills(row.tools).slice(0, ASSISTANT_QUIET_MAX_FILE_PILLS);

  return {
    lead,
    stepCount,
    durationLabel,
    line: parts.join(" · "),
    filePills,
  };
}
